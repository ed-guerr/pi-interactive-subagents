/** Test-only direct child probe. Not a process-tree supervisor or live preflight. */
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const token = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const sha = /^[0-9a-f]{64}$/;
const runner = join(dirname(fileURLToPath(import.meta.url)), "probe-runner.mjs");
type Options = { artifactDir: string; privateBin: string; runId: string; nodePath: string; cliPath: string; cliSha256: string; profile: string; model: string };
export type ProbeIdentity = { attemptId: string; name: string; sessionPath: string };
export type PreparedProbe = { shimPath: string; runDir: string; runId: string; cliSha256: string };
function dir(path: string, label: string): string {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`${label} must be absolute`);
  const real = realpathSync(path);
  if (!statSync(real).isDirectory()) throw new Error(`${label} must be a directory`);
  return real;
}
function file(path: string, label: string): string {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`${label} must be absolute`);
  const real = realpathSync(path);
  if (!statSync(real).isFile()) throw new Error(`${label} must be a file`);
  accessSync(real, constants.X_OK);
  return real;
}
function overlaps(a: string, b: string): boolean {
  const within = (x: string, y: string) => { const r = relative(x, y); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  return within(a, b) || within(b, a);
}
function safe(value: string, label: string) { if (typeof value !== "string" || !token.test(value) || value === "." || value === "..") throw new Error(`Invalid ${label}`); }
function shell(path: string): string { return `'${path.replace(/'/g, "'\\''")}'`; }
export function prepareProbe(options: Options): PreparedProbe {
  safe(options.runId, "run identity");
  if (typeof options.model !== "string" || !options.model.trim() || options.model !== options.model.trim() || /[\x00-\x1f\x7f]/.test(options.model)) throw new Error("Explicit model required");
  const artifactDir = dir(options.artifactDir, "artifactDir"), privateBin = dir(options.privateBin, "privateBin"), profile = dir(options.profile, "profile");
  if (overlaps(artifactDir, privateBin) || overlaps(profile, artifactDir) || overlaps(profile, privateBin)) throw new Error("Probe artifact, private bin and profile directories must be isolated");
  for (const path of [artifactDir, privateBin]) {
    const stat = statSync(path);
    if ((stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Probe directories must be owner-private and owned by this user");
  }
  const nodePath = file(options.nodePath, "nodePath"), cliPath = file(options.cliPath, "cliPath");
  if (overlaps(profile, cliPath) || overlaps(profile, nodePath)) throw new Error("Executables must be outside the profile");
  if (!sha.test(options.cliSha256) || createHash("sha256").update(readFileSync(cliPath)).digest("hex") !== options.cliSha256) throw new Error("Pinned CLI fingerprint mismatch");
  const runDir = join(artifactDir, `probe-${options.runId}`);
  mkdirSync(runDir, { mode: 0o700 });
  const config = { version: 1, runId: options.runId, cliPath, cliSha256: options.cliSha256, profile, model: options.model, runDir };
  const configPath = join(runDir, "config.json");
  writeFileSync(configPath, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  const shimPath = join(privateBin, "pi");
  writeFileSync(shimPath, `#!/bin/sh\nexec ${shell(nodePath)} ${shell(runner)} ${shell(configPath)} "$@"\n`, { flag: "wx", mode: 0o700 });
  return { shimPath, runDir, runId: options.runId, cliSha256: options.cliSha256 };
}
export function sessionFingerprint(path: string): string {
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) throw new Error("Invalid session identity path");
  return createHash("sha256").update(path).digest("hex");
}
/** Validates record structure; starting/unknown do not prove process exit. */
export function classifyProbeRecord(value: any): any {
  const invalid = () => { throw new Error("Malformed or incomplete probe record"); };
  const validToken = (v: unknown) => typeof v === "string" && token.test(v) && v !== "." && v !== "..";
  const validHash = (v: unknown) => typeof v === "string" && sha.test(v);
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1 || !validToken(value.runId) || !validToken(value.attemptId) || !validToken(value.name) || !validHash(value.sessionSha256) || !validHash(value.cliSha256) || !Number.isSafeInteger(value.wrapperPid) || value.wrapperPid < 1) invalid();
  const allowed = new Set(["version", "runId", "attemptId", "name", "sessionSha256", "cliSha256", "wrapperPid", "phase", "rootPid", "exitCode", "signal", "errorCode"]);
  if (Object.keys(value).some(key => !allowed.has(key))) invalid();
  if (!["starting", "spawn-error", "exit-observed", "unknown"].includes(value.phase)) invalid();
  if (value.rootPid !== undefined && (!Number.isSafeInteger(value.rootPid) || value.rootPid < 1)) invalid();
  if (value.phase === "exit-observed") {
    if (!value.rootPid || !((Number.isInteger(value.exitCode) && value.exitCode >= 0 && value.exitCode <= 255 && value.signal === null) || (value.exitCode === null && typeof value.signal === "string" && /^SIG[A-Z0-9]+$/.test(value.signal)))) invalid();
  } else if (value.exitCode !== undefined || value.signal !== undefined) invalid();
  if (value.phase === "spawn-error" && (typeof value.errorCode !== "string" || !/^[A-Z0-9_]{1,64}$/.test(value.errorCode))) invalid();
  if (value.phase !== "spawn-error" && value.errorCode !== undefined) invalid();
  return value;
}
export function readProbe(probe: PreparedProbe, identity: ProbeIdentity): any {
  safe(identity.attemptId, "attempt identity"); safe(identity.name, "child name");
  const sessionSha256 = sessionFingerprint(identity.sessionPath);
  let record;
  try { record = JSON.parse(readFileSync(join(probe.runDir, `${identity.attemptId}.json`), "utf8")); }
  catch (cause) { throw new Error("Probe record missing or malformed; outcome unknown, retain artifacts", { cause }); }
  classifyProbeRecord(record);
  if (record.runId !== probe.runId || record.attemptId !== identity.attemptId || record.name !== identity.name || record.sessionSha256 !== sessionSha256 || record.cliSha256 !== probe.cliSha256) throw new Error("Probe record identity or CLI fingerprint mismatch; retain artifacts");
  return record;
}

/** Coordinator-owned latch: reserve before delivery, never retry an uncertain delivery. */
export class ProbeLaunchGate {
  private pending?: { operation: string; name: string; identity?: ProbeIdentity };
  private blocked = false;
  private readonly usedTasks = new Map<string, Set<string>>();
  reserve(operation: "subagent" | "subagent_message", name: string, task: unknown): void {
    if (this.blocked || this.pending) throw new Error("Probe launch blocked: prior outcome unresolved");
    if (operation !== "subagent" && operation !== "subagent_message") throw new Error("Invalid launch operation");
    safe(name, "child name");
    if (typeof task !== "string" || !task.trim() || task.length > 65536) throw new Error("Nonempty bounded exact task is required for attempt correlation");
    const used = this.usedTasks.get(name) ?? new Set<string>();
    if (operation === "subagent" && used.size) throw new Error("Child name already used in this host; attribution would be ambiguous");
    const fingerprint = createHash("sha256").update(task).digest("hex");
    if (used.has(fingerprint)) throw new Error("Attempt task was already used for this child; result attribution would be ambiguous");
    used.add(fingerprint);
    this.usedTasks.set(name, used);
    this.pending = { operation, name };
  }
  deliveryFailed(): void {
    if (!this.pending) throw new Error("No reserved delivery");
    this.blocked = true;
  }
  block(): void { this.blocked = true; }
  bindReceipt(receipt: any): ProbeIdentity {
    if (!this.pending || this.pending.identity || this.blocked) throw new Error("Probe launch blocked: no unbound delivery");
    try {
      const details = receipt?.details;
      if (receipt?.isError === true || !details || details.error || details.status !== "started" || details.name !== this.pending.name) throw new Error("Invalid started receipt");
      const identity = { attemptId: details.id, name: details.name, sessionPath: details.sessionFile };
      safe(identity.attemptId, "attempt identity"); safe(identity.name, "child name"); sessionFingerprint(identity.sessionPath);
      this.pending.identity = identity;
      return identity;
    } catch (cause) {
      this.blocked = true;
      throw new Error("Invalid or ambiguous launch receipt; further launches blocked", { cause });
    }
  }
  reconcile(probe: PreparedProbe): any {
    if (!this.pending || this.blocked) throw new Error("Probe launch blocked: no reconcilable attempt");
    try {
      if (!this.pending.identity) throw new Error("Receipt not bound");
      const record = readProbe(probe, this.pending.identity);
      if (record.phase !== "exit-observed") throw new Error(`Probe outcome ${record.phase}; retain artifacts`);
      try { lstatSync(join(probe.runDir, "active.lock")); throw new Error("Probe lock remains; cleanup uncertain"); }
      catch (error: any) { if (error?.code !== "ENOENT") throw error; }
      this.pending = undefined;
      return record;
    } catch (cause) {
      this.blocked = true;
      throw new Error("Probe outcome uncertain; further launches blocked, retain artifacts", { cause });
    }
  }
}
