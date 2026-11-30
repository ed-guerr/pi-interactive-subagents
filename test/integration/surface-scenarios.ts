/** Owned-context surface checks; mux and attestation must come from the future adapter. */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateIntegrationConfig } from "./config.ts";

/** Static checks and explicit adapter attestation are both mandatory. */
export async function frozenSurfaceScenario(input: unknown, owner: any, timeout: number) {
  if (typeof owner?.inspectProgram !== "function") throw new Error("Owned backend inspectProgram evidence is required");
  const config = validateIntegrationConfig(input, process.env);
  if (!config) throw new Error("Explicit configuration required");
  if (process.env.PI_SUBAGENT_MUX !== config.backend) throw new Error("Explicit backend environment must match configuration");
  const manifest = JSON.parse(readFileSync(config.source.manifest, "utf8"));
  if (!Object.hasOwn(manifest.files, "pi-extension/subagents/mux.ts")) throw new Error("Frozen mux source must be pinned");
  const mux = await import(pathToFileURL(join(config.source.root, "pi-extension/subagents/mux.ts")).href);
  const guarded = {
    attest: async (surface?: string) => {
      validateIntegrationConfig(input, process.env);
      if (process.env.PI_SUBAGENT_MUX !== config.backend || typeof owner?.attest !== "function" || await owner.attest(surface) !== true) return false;
      validateIntegrationConfig(input, process.env);
      return process.env.PI_SUBAGENT_MUX === config.backend;
    },
    inspect: () => owner.inspect(),
    inspectProgram: (surface: string) => owner.inspectProgram(surface),
  };
  return surfaceScenario(mux, guarded, timeout);
}
export async function surfaceScenario(mux: any, owner: any, timeout: number) {
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483_647) throw new Error("Invalid surface timeout");
  if (typeof owner?.attest !== "function" || typeof owner?.inspect !== "function" || typeof owner?.inspectProgram !== "function") throw new Error("Owned backend inspectProgram and ownership inspection are required before allocation");
  const deadline = Date.now() + timeout;
  const left = () => { const ms = deadline - Date.now(); if (ms <= 0) throw new Error("Surface deadline exceeded; retain context"); return ms; };
  const attest = async (surface?: string) => { if (await owner.attest(surface) !== true) throw new Error("Surface ownership uncertain; retain context"); };
  const within = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([Promise.resolve().then(fn), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Surface deadline exceeded; retain context")), left()); })]); }
    finally { if (timer) clearTimeout(timer); }
  };
  await within(() => attest());
  const before = await within(() => owner.inspect());
  if (!before?.window || !before?.focus || !before?.anchor || before.focus !== before.anchor) throw new Error("Owned context anchor or focus invalid");
  const surface = await within(() => mux.createSurface("integration-surface"));
  if (typeof surface !== "string" || !surface) throw new Error("Surface launch outcome uncertain");
  await within(() => attest(surface));
  const marker = `SURFACE_${randomBytes(16).toString("hex")}`;
  const split = Math.floor(marker.length / 2);
  const command = `printf '%s%s\\n' '${marker.slice(0, split)}' '${marker.slice(split)}'`;
  if (command.includes(marker)) throw new Error("Unsafe sentinel command");
  await within(() => attest(surface));
  await within(() => mux.sendCommand(surface, command));
  for (;;) {
    await within(() => attest(surface));
    const screen = await within(() => mux.readScreenAsync(surface, 200));
    if (typeof screen === "string" && screen.split(/\r?\n/).includes(marker)) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(50, left())));
  }
  await within(() => attest(surface));
  const splitSurface = await within(() => mux.createSurfaceSplit("integration-split", "down", surface));
  if (typeof splitSurface !== "string" || !splitSurface || splitSurface === surface) throw new Error("Split outcome uncertain");
  await within(() => attest(splitSurface));
  const after = await within(() => owner.inspect());
  if (after?.window !== before.window || after.focus !== before.focus || after.anchor !== before.anchor || !Array.isArray(after.sizes)) throw new Error("Owned-window focus or layout mismatch");
  for (const pane of [before.anchor, surface, splitSurface]) {
    const match = after.sizes.filter((s: any) => s.pane === pane);
    if (match.length !== 1 || !Number.isFinite(match[0].width) || !Number.isFinite(match[0].height) || match[0].width < 3 || match[0].height < 3) throw new Error("Owned pane size missing or too small");
  }
  // A shell sentinel is not process exit. Exit both owned roots, then use a
  // separately attested backend program observation for each exact surface.
  for (const pane of [splitSurface, surface]) {
    await within(() => attest(pane));
    await within(() => mux.sendCommand(pane, "exit"));
  }
  for (const pane of [splitSurface, surface]) {
    for (;;) {
      await within(() => attest(pane));
      const observation = await within(() => owner.inspectProgram(pane));
      if (!observation || observation.surface !== pane) throw new Error("Program exit observation identity mismatch; retain context");
      if (observation.state === "exited") {
        if (observation.exitCode !== 0) throw new Error("Program exit was nonzero or unknown; retain context");
        break;
      }
      if (observation.state !== "running") throw new Error("Program exit is unknown; retain context");
      await new Promise(resolve => setTimeout(resolve, Math.min(50, left())));
    }
  }
  return { surface, splitSurface, marker };
}
