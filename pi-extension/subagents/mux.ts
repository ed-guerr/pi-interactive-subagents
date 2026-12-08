/**
 * Mux selector — picks the terminal multiplexer backend (tmux or rex) and
 * re-exports a single unified surface API. index.ts imports only from here,
 * so backends stay swappable without touching the extension logic.
 *
 * Backend preference:
 *   1. PI_SUBAGENT_MUX=tmux|rex forces a backend (upstream-compatible name)
 *   2. otherwise rex wins when running inside a Rex terminal ($REX_BLOCK)
 *   3. then tmux when running inside tmux ($TMUX)
 *
 * When both are present (e.g. tmux nested inside a Rex pane), Rex wins:
 * subagent blocks then land where the Rex app and the agent's capture tools
 * can see them.
 */
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { existsSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import {
  isTmuxAvailable,
  createSurface as tmuxCreateSurface,
  createSurfaceSplit as tmuxCreateSurfaceSplit,
  sendCommand as tmuxSendCommand,
  readScreen as tmuxReadScreen,
  readScreenAsync as tmuxReadScreenAsync,
  closeSurface as tmuxCloseSurface,
  shellEscape,
  type PollResult as BasePollResult,
} from "./tmux.ts";
import {
  isRexAvailable,
  createSurface as rexCreateSurface,
  createSurfaceSplit as rexCreateSurfaceSplit,
  spawnSurfaceFromScript as rexSpawnSurfaceFromScript,
  sendCommand as rexSendCommand,
  readScreen as rexReadScreen,
  readScreenAsync as rexReadScreenAsync,
  closeSurface as rexCloseSurface,
  readExitCode as rexReadExitCode,
} from "./rex.ts";

export type MuxBackend = "tmux" | "rex";

export { shellEscape };
// Only a numeric one-phase exit probe is evidence that the pane program exited.
// Other existing completion signals retain their historical reason/exitCode.
export type PollResult = BasePollResult & { completionEvidence?: "exit-probe" };

function muxPreference(): MuxBackend | null {
  const pref = (process.env.PI_SUBAGENT_MUX ?? "").trim().toLowerCase();
  if (pref === "tmux" || pref === "rex") return pref;
  return null;
}

export function getMuxBackend(): MuxBackend | null {
  const pref = muxPreference();
  if (pref === "tmux") return isTmuxAvailable() ? "tmux" : null;
  if (pref === "rex") return isRexAvailable() ? "rex" : null;

  if (isRexAvailable()) return "rex";
  if (isTmuxAvailable()) return "tmux";
  return null;
}

export function isMuxAvailable(): boolean {
  return getMuxBackend() !== null;
}

export function muxSetupHint(): string {
  const tmuxHint = "Start pi inside tmux (`tmux new -A -s pi 'pi'`)";
  const rexHint = "Start pi inside a Rex terminal (a Rex app pane, or `rex new` and run `pi`)";
  const pref = muxPreference();
  if (pref === "tmux") return `${tmuxHint}.`;
  if (pref === "rex") return `${rexHint}.`;
  return `${tmuxHint} or ${rexHint}.`;
}

function requireBackend(): MuxBackend {
  const backend = getMuxBackend();
  if (!backend) {
    throw new Error(`No supported terminal multiplexer found. ${muxSetupHint()}`);
  }
  return backend;
}

// ── Unified surface API ──

export function createSurface(name: string): string {
  const backend = requireBackend();
  return backend === "rex" ? rexCreateSurface(name) : tmuxCreateSurface(name);
}

export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  const backend = requireBackend();
  return backend === "rex"
    ? rexCreateSurfaceSplit(name, direction, fromSurface)
    : tmuxCreateSurfaceSplit(name, direction, fromSurface);
}

export function sendCommand(surface: string, command: string): void {
  const backend = requireBackend();
  if (backend === "rex") {
    rexSendCommand(surface, command);
  } else {
    tmuxSendCommand(surface, command);
  }
}

/**
 * Write the launch script for a subagent. Shared by both backends — the
 * script avoids line-width issues when typing long commands and preserves
 * the exact invocation for debugging. Returns the script path.
 */
export function writeLaunchScript(
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o755,
  });
  return scriptPath;
}

/**
 * Send a long command to a surface by writing it to a script file first,
 * then typing `bash <script>` into the surface's shell.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath = writeLaunchScript(command, options);
  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

/**
 * One-phase spawn (rex only): write the launch script, then create a block
 * whose own program is that script. No shell to wait for, no typed command
 * to drop, and the pane's exit status becomes the script's exit status.
 * The pane is kept open after exit so the sentinel and process state stay
 * readable; the extension closes it afterwards.
 */
export function spawnSurfaceOnePhase(
  name: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  if (requireBackend() !== "rex") {
    throw new Error("spawnSurfaceOnePhase is only supported on the rex backend");
  }
  const scriptPath = writeLaunchScript(command, options);
  return rexSpawnSurfaceFromScript(name, scriptPath);
}

export function readScreen(surface: string, lines = 50): string {
  const backend = requireBackend();
  return backend === "rex" ? rexReadScreen(surface, lines) : tmuxReadScreen(surface, lines);
}

export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
  const backend = requireBackend();
  return backend === "rex"
    ? rexReadScreenAsync(surface, lines)
    : tmuxReadScreenAsync(surface, lines);
}

export function closeSurface(surface: string): void {
  const backend = requireBackend();
  if (backend === "rex") {
    rexCloseSurface(surface);
  } else {
    tmuxCloseSurface(surface);
  }
}

/**
 * The active backend's pane-program exit probe, or null when the backend
 * has no cheap exit query (tmux) or the surface is a shell pane.
 *
 * Returns:
 *   number    — the pane program has exited with this code
 *   "running" — the pane program is still running
 *   "unknown" — no child/exit evidence; fall back to screen observation
 *   "missing" — requested pane is confirmed absent, not proof of process exit
 * Infrastructure/malformed responses may throw; polling allows bounded recovery.
 */
export type ExitProbe = (surface: string) => number | "running" | "unknown" | "missing";

export function getExitProbe(): ExitProbe | null {
  return getMuxBackend() === "rex" ? rexReadExitCode : null;
}

// ── Shared exit polling ──

export interface PollOptions {
  interval: number;
  sessionFile?: string;
  sentinelFile?: string;
  onTick?: (elapsed: number) => void;
  /**
   * Optional authoritative exit-code probe for one-phase surfaces (rex).
   * When set and the pane program has exited, its code is returned without
   * screen scraping. "running" skips the scrape for the tick. Other states
   * and probe failures try screen observation; continuous loss has a 60s grace.
   */
  exitProbe?: ExitProbe;
  /** Grace after a sidecar outcome to confirm one-phase exit (default 30s).
   * Expiry returns weak outcome evidence; the watcher must retain ownership. */
  exitConfirmationTimeoutMs?: number;
}

function interpretExitSidecar(data: any): PollResult {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

/**
 * Sidecars describe agent outcome, not process exit. For one-phase surfaces,
 * retain that outcome while awaiting the authoritative numeric exit probe.
 * Without a probe, preserve legacy sidecar/hook/screen completion behavior.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: PollOptions,
  screenReader: (surface: string, lines: number) => Promise<string> = readScreenAsync,
): Promise<PollResult> {
  const start = Date.now();
  const confirmationTimeout = options.exitConfirmationTimeoutMs ?? 30_000;
  if (!Number.isSafeInteger(confirmationTimeout) || confirmationTimeout < 0) throw new Error("Invalid exit confirmation timeout");
  let pendingSidecar: PollResult | undefined;
  let sidecarObservedAt = 0;
  let observationLostAt: number | undefined;
  let observationFailure = "process observation unavailable";
  let observationCause: unknown;
  const failureSummary = (cause: unknown) => cause instanceof Error ? cause.message.split("\n")[0].slice(0, 240) : "unknown observation failure";
  function readSidecar(): PollResult | undefined {
    if (!options.sessionFile || pendingSidecar) return pendingSidecar;
    const exitFile = `${options.sessionFile}.exit`;
    let data: unknown;
    try { data = JSON.parse(readFileSync(exitFile, "utf-8")); }
    catch (cause: any) {
      // The legacy writer creates then writes this file in place. An observer
      // can see incomplete JSON; leave it intact for the next tick/session fallback.
      if (cause?.code === "ENOENT" || cause instanceof SyntaxError) return undefined;
      throw new Error(`Cannot read subagent outcome sidecar ${exitFile}; process exit is uncertain; inspect retained attempt`, { cause });
    }
    const outcome = interpretExitSidecar(data);
    if (!options.exitProbe) {
      rmSync(exitFile, { force: true });
      return outcome;
    }
    // Leave durable evidence in place if confirmation times out or is cancelled.
    pendingSidecar = outcome;
    sidecarObservedAt = Date.now();
    return outcome;
  }

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    const outcome = readSidecar();
    if (outcome && !options.exitProbe) return outcome;

    // Check Claude sentinel file (written by plugin Stop hook)
    if (!pendingSidecar && options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    // Authoritative exit probe (one-phase rex surfaces). Observation failure
    // starts a recovery window, not immediate abandonment or invented exit.
    let probed: ReturnType<ExitProbe> | undefined;
    let probeFailure: unknown;
    if (options.exitProbe) {
      try { probed = options.exitProbe(surface); }
      catch (cause) { probeFailure = cause; }
      if (typeof probed === "number" && (!pendingSidecar || Number.isSafeInteger(probed))) {
        if (pendingSidecar) rmSync(`${options.sessionFile}.exit`, { force: true });
        return { ...(pendingSidecar ?? { reason: "sentinel" as const }), exitCode: probed, ...(Number.isSafeInteger(probed) ? { completionEvidence: "exit-probe" as const } : {}) };
      }
      if (pendingSidecar && Date.now() - sidecarObservedAt >= confirmationTimeout) return pendingSidecar;
      if (probed === "running") {
        observationLostAt = undefined; observationCause = undefined;
      } else {
        observationLostAt ??= Date.now();
        observationCause = probeFailure;
        observationFailure = probed === "missing" ? `pane ${JSON.stringify(surface)} missing` : probeFailure ? failureSummary(probeFailure) : "process observation unavailable";
      }
      if (probed === "running" || pendingSidecar) {
        // A pending sidecar has its own shorter exit-confirmation grace.
        const elapsed = Math.floor((Date.now() - start) / 1000);
        options.onTick?.(elapsed);
        await sleepTick(options.interval, signal);
        continue;
      }
      // Unknown/missing/failed probe — try independent screen observation.
    }

    // Slow path: read terminal screen for sentinel (crash detection)
    try {
      const screen = await screenReader(surface, 5);
      const match = screen.match(/__SUBAGENT_DONE_(\d+)__/);
      if (match) {
        return { reason: "sentinel", exitCode: parseInt(match[1], 10) };
      }
      // A reachable pane is observation recovery, not numeric exit evidence.
      observationLostAt = undefined; observationCause = undefined;
    } catch (cause) {
      // Preserve the probe's more specific classification if it has one.
      if (!probeFailure && probed !== "missing") {
        observationFailure = failureSummary(cause); observationCause = cause;
      } else observationCause ??= cause;
    }
    if (options.exitProbe && observationLostAt !== undefined && Date.now() - observationLostAt >= 60_000) {
      throw new Error(`Subagent observation lost: ${observationFailure}; process exit unknown, attempt and ownership retained. Inspect and reconcile before further work; no automatic retry.`, { cause: observationCause });
    }

    const elapsed = Math.floor((Date.now() - start) / 1000);
    options.onTick?.(elapsed);

    await sleepTick(options.interval, signal);
  }
}

function sleepTick(interval: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Aborted"));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, interval);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const __pollForExitTest__ = { interpretExitSidecar };
