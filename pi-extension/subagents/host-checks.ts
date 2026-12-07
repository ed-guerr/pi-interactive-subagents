import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { acquireNamedWorkspace, inspectNamedWorkspace, releaseWorkspaceClaim, WorkspaceOwnerConflict } from "./workspace-lifecycle.ts";
import { observeWorkspace, observationPolicy } from "./workspace-observation.ts";
import { writePrivateGuidance } from "./session.ts";

const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const exact = (v: any, keys: string[]) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(",") === keys.sort().join(",");

/** Trust is for the current session root, not an arbitrary model-selected cwd. */
export function assertCheckTrust(ctx: { cwd: string; isProjectTrusted?: () => boolean }, selected: string): string {
  if (typeof ctx.isProjectTrusted !== "function" || ctx.isProjectTrusted() !== true) throw new Error("Host checks require a trusted project session and a supported Pi trust API; open and trust a parent session at the source repository root");
  const root = realpathSync(ctx.cwd), chosen = realpathSync(selected);
  if (root !== chosen) throw new Error("Host checks require the selected source root to match the current session root; open and trust a parent session at that root");
  return root;
}
function readConfig(root: string, id?: string) {
  if (id !== undefined && !namePattern.test(id)) throw new Error("Invalid check name");
  const dir = join(root, ".pi"), path = join(dir, "subagent-checks.json");
  const ds = lstatSync(dir);
  if (!ds.isDirectory() || ds.isSymbolicLink()) throw new Error(`Unsafe host check configuration directory: ${dir}`);
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error("Safe host check configuration reads unavailable");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > 65536) throw new Error(`Unsafe host check configuration: ${path}`);
    raw = readFileSync(fd);
    const after = fstatSync(fd);
    if (raw.length !== st.size || st.size !== after.size || st.mtimeMs !== after.mtimeMs || st.ctimeMs !== after.ctimeMs) throw new Error(`Host check configuration changed while reading: ${path}`);
  } finally { closeSync(fd); }
  const doc = JSON.parse(raw.toString("utf8"));
  if (!exact(doc, ["version", "checks"]) || doc.version !== 1 || !doc.checks || typeof doc.checks !== "object" || Array.isArray(doc.checks) || Object.keys(doc.checks).length > 128) throw new Error(`Invalid host check configuration: ${path}`);
  for (const [name, value] of Object.entries(doc.checks) as [string, any][]) {
    if (!namePattern.test(name) || !exact(value, ["command", "cwd", "timeoutMs"]) || !Array.isArray(value.command) || value.command.length < 1 || value.command.length > 128 || value.command.some((s: unknown) => typeof s !== "string" || !s.length || Buffer.byteLength(s) > 4096 || s.includes("\0")) || typeof value.cwd !== "string" || !value.cwd || value.cwd.length > 4096 || isAbsolute(value.cwd) || value.cwd.split("/").includes("..") || value.cwd.includes("\0") || !Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > 300000) throw new Error(`Invalid host check definition ${name} in ${path}`);
  }
  if (id !== undefined && !Object.hasOwn(doc.checks, id)) throw new Error(`Host check ${id} not configured in ${path}`);
  return { definition: id === undefined ? undefined : doc.checks[id] as { command: string[]; cwd: string; timeoutMs: number }, checks: doc.checks as Record<string, { command: string[]; cwd: string; timeoutMs: number }>, configPath: path, configHash: createHash("sha256").update(raw).digest("hex") };
}
export function discoverHostChecks(root: string) {
  return readConfig(root).checks;
}
function observeConfig(root: string, id: string): { state: "available"; hash: string } | { state: "unavailable"; reason: string } {
  try { return { state: "available", hash: readConfig(root, id).configHash }; }
  catch (error: any) {
    const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(error.code) ? error.code : undefined;
    const cause = error instanceof SyntaxError ? "malformed JSON" : code === "ENOENT" ? "missing (ENOENT)" : code === "EACCES" || code === "EPERM" ? `permission denied (${code})` : code === "ELOOP" ? "unsafe symbolic link (ELOOP)" : code ? `filesystem error (${code})` : typeof error?.message === "string" && error.message.startsWith("Unsafe host check") ? "unsafe configuration" : typeof error?.message === "string" && error.message.startsWith("Invalid host check") ? "invalid configuration" : typeof error?.message === "string" && error.message.startsWith("Host check ") ? "check definition unavailable" : "configuration read or validation failed";
    return { state: "unavailable", reason: `Trusted configuration read: ${cause}` };
  }
}
function syncDir(dir: string) { const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try { fsyncSync(fd); } finally { closeSync(fd); } }
function publish(path: string, record: unknown) {
  const temp = `${path}.${randomBytes(16).toString("hex")}.tmp`;
  writePrivateGuidance(temp, JSON.stringify(record));
  renameSync(temp, path); syncDir(dirname(path));
}
export function readHostCheckRecord(path: string): any {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 || st.size > 65536 || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw new Error("Unsafe host check record");
    const raw = readFileSync(fd), after = fstatSync(fd);
    if (raw.length !== st.size || st.size !== after.size || st.mtimeMs !== after.mtimeMs || st.ctimeMs !== after.ctimeMs) throw new Error("Host check record changed while reading");
    const v = JSON.parse(raw.toString("utf8"));
    const fields = ["version", "attempt", "workspace", "branch", "path", "check", "command", "cwd", "timeoutMs", "configPath", "configHash", "startedAt", "logPath", "outcome", "pid", "commandPid", "exitCode", "signal", "durationMs", "truncated", "execution", "cleanup", "evidence"];
    if (v?.version === 2) fields.push("observations");
    if (v?.logError !== undefined) fields.push("logError");
    if (v?.startupError !== undefined) fields.push("startupError");
    if (v?.spawnError !== undefined) fields.push("spawnError");
    if (v?.diagnostic !== undefined) fields.push("diagnostic");
    if (!exact(v, fields) || ![1, 2].includes(v.version) || !/^[a-f0-9]{32}$/.test(v.attempt) || !namePattern.test(v.workspace) || !namePattern.test(v.check) || !/^pi-workspace\/[a-f0-9]{32}$/.test(v.branch) || ![v.path, v.cwd, v.configPath, v.logPath].every((p: unknown) => typeof p === "string" && isAbsolute(p)) || !/^[a-f0-9]{64}$/.test(v.configHash) || !Array.isArray(v.command) || !v.command.length || v.command.length > 128 || v.command.some((s: unknown) => typeof s !== "string" || !s.length || Buffer.byteLength(s) > 4096) || !Number.isInteger(v.timeoutMs) || v.timeoutMs < 1 || v.timeoutMs > 300000 || !Number.isFinite(Date.parse(v.startedAt)) || !["running", "passed", "failed", "cancelled", "timed-out", "uncertain"].includes(v.outcome) || !(v.pid === null || Number.isInteger(v.pid) && v.pid > 0) || !(v.commandPid === null || Number.isInteger(v.commandPid) && v.commandPid > 0) || !(v.exitCode === null || Number.isInteger(v.exitCode)) || !(v.signal === null || typeof v.signal === "string") || !(v.durationMs === null || Number.isInteger(v.durationMs) && v.durationMs >= 0) || typeof v.truncated !== "boolean" || (v.spawnError !== undefined && typeof v.spawnError !== "string") || (v.diagnostic !== undefined && typeof v.diagnostic !== "string")) throw new Error("Invalid host check record");
    if (v.version === 2) {
      const observationValid = (o: any) => o === null || (o && (o.state === "available" ? exact(o, ["state", "digest", "at"]) && /^[a-f0-9]{64}$/.test(o.digest) : o.state === "unavailable" && exact(o, ["state", "reason", "at"]) && typeof o.reason === "string" && o.reason.length > 0 && o.reason.length <= 200) && typeof o.at === "string" && Number.isFinite(Date.parse(o.at)));
      const obs = v.observations;
      const configValid = (c: any) => c === null || (c?.state === "available" ? exact(c, ["state", "hash"]) && typeof c.hash === "string" && /^[a-f0-9]{64}$/.test(c.hash) : c?.state === "unavailable" && exact(c, ["state", "reason"]) && typeof c.reason === "string" && c.reason.length > 0 && c.reason.length <= 200);
      if (!exact(obs, ["policy", "before", "after", "afterConfig"]) || JSON.stringify(obs.policy) !== JSON.stringify(observationPolicy) || !observationValid(obs.before) || !observationValid(obs.after) || !configValid(obs.afterConfig) || obs.before === null || (obs.after === null) !== (obs.afterConfig === null) || (obs.after !== null && v.cleanup !== "settled") || (v.outcome !== "running" && v.outcome !== "uncertain" && v.cleanup === "settled" && obs.after === null)) throw new Error("Invalid host check observation metadata");
    }
    const runDir = dirname(path), nameDir = dirname(runDir);
    const identityPath = join(nameDir, "identity.json"), identityFd = openSync(identityPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let identity: any;
    try { const s = fstatSync(identityFd); if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o7777) !== 0o600 || s.size > 65536 || (typeof process.getuid === "function" && s.uid !== process.getuid())) throw new Error("Unsafe workspace identity"); identity = JSON.parse(readFileSync(identityFd, "utf8")); } finally { closeSync(identityFd); }
    const inside = relative(v.path, v.cwd);
    if (path !== join(runDir, "record.json") || runDir !== join(nameDir, `check-${v.attempt}`) || nameDir !== join(dirname(nameDir), v.workspace) || identity.version !== 1 || identity.name !== v.workspace || nameDir !== join(identity.common, "pi-managed-workspaces", "names", v.workspace) || identity.workspace?.branch !== v.branch || identity.workspace?.path !== v.path || v.path !== join(identity.common, "pi-managed-workspaces", "worktrees", v.branch.slice("pi-workspace/".length)) || v.configPath !== join(identity.workspace?.source, ".pi", "subagent-checks.json") || v.logPath !== join(runDir, "output.log") || inside === ".." || inside.startsWith("../") || isAbsolute(inside)) throw new Error("Host check record binding mismatch");
    const noExit = v.exitCode === null && v.signal === null;
    const validExit = (Number.isInteger(v.exitCode) && v.exitCode >= 0 && v.signal === null) || (v.exitCode === null && typeof v.signal === "string" && v.signal.length > 0);
    const noCommand = v.commandPid === null && noExit;
    const executionValid = v.execution === "not-started" ? noCommand : v.execution === "running" ? v.pid !== null && noExit : v.execution === "exited" ? v.pid !== null && v.commandPid !== null && validExit : v.execution === "spawn-failed" ? noCommand && typeof v.spawnError === "string" && v.spawnError.length > 0 : v.execution === "interrupted" ? v.pid !== null && noExit : v.execution === "unknown" ? v.pid !== null : false;
    const errorValid = (x: unknown) => x === undefined || typeof x === "string" && x.length > 0 && x.length <= 256;
    const startupFailure = v.execution === "not-started" && v.pid !== null && typeof v.startupError === "string";
    if (!executionValid || !["not-needed", "pending", "settled", "uncertain"].includes(v.cleanup) || !["complete", "incomplete"].includes(v.evidence) || !errorValid(v.logError) || !errorValid(v.startupError) || !errorValid(v.spawnError) || !errorValid(v.diagnostic) || (v.pid === null && (v.commandPid !== null || !["not-started", "spawn-failed"].includes(v.execution))) || (v.outcome === "running" && (v.durationMs !== null || v.cleanup !== "pending" || v.execution !== "not-started")) || (v.outcome !== "running" && (v.durationMs === null || v.cleanup === "pending")) || (v.outcome === "passed" && (v.execution !== "exited" || v.exitCode !== 0 || v.cleanup !== "settled" || v.evidence !== "complete")) || (v.outcome === "failed" && !(v.execution === "spawn-failed" || v.execution === "exited" && (v.signal !== null || v.exitCode !== null && v.exitCode !== 0) || startupFailure)) || (["failed", "passed", "cancelled", "timed-out"].includes(v.outcome) && !["settled", "not-needed"].includes(v.cleanup)) || (v.cleanup === "not-needed" && v.pid !== null) || (v.outcome !== "running" && v.pid === null && v.cleanup !== "not-needed") || (v.outcome === "timed-out" && v.pid === null) || (["cancelled", "timed-out"].includes(v.outcome) && (v.execution === "unknown" || v.execution === "running")) || (v.evidence === "complete" && (v.logError !== undefined || v.startupError !== undefined)) || (v.evidence === "incomplete" && v.logError === undefined && v.startupError === undefined)) throw new Error("Invalid host check record state");
    // Error fields are evidence about a specific phase, not free-form annotations.
    if ((v.spawnError !== undefined && !(v.execution === "spawn-failed" || v.execution === "unknown" && v.outcome === "uncertain" || v.execution === "not-started" && v.pid !== null && v.outcome !== "running")) || (v.startupError !== undefined && !(v.execution === "not-started" && v.pid !== null && ["failed", "uncertain"].includes(v.outcome) && v.evidence === "incomplete")) || (v.logError !== undefined && !(v.outcome === "uncertain" && v.evidence === "incomplete"))) throw new Error("Invalid host check error state");
    return v;
  } finally { closeSync(fd); }
}
export function inspectHostCheck(input: { ctx: { cwd: string; isProjectTrusted?: () => boolean }; cwd?: string; workspace: string; attempt: string }) {
  if (process.env.PI_SUBAGENT === "1") throw new Error("Host check inspection is parent-only");
  if (!namePattern.test(input.workspace) || !/^[a-f0-9]{32}$/.test(input.attempt)) throw new Error("Invalid workspace or check attempt identifier");
  const root = assertCheckTrust(input.ctx, input.cwd ?? input.ctx.cwd);
  const identity = inspectNamedWorkspace(root, input.workspace);
  const recordPath = join(identity.directory, `check-${input.attempt}`, "record.json");
  const record = readHostCheckRecord(recordPath);
  if (record.attempt !== input.attempt || record.workspace !== input.workspace || record.path !== identity.workspace.path || record.branch !== identity.workspace.branch) throw new Error("Host check identity mismatch");
  const log = lstatSync(record.logPath);
  if (!log.isFile() || log.isSymbolicLink() || log.nlink !== 1 || (log.mode & 0o7777) !== 0o600 || (typeof process.getuid === "function" && log.uid !== process.getuid())) throw new Error("Unsafe host check log");
  const at = new Date().toISOString();
  const advisory = "Advisory cooperative observation, not an atomic snapshot or security boundary; unmanaged changes and hostile path substitution may escape detection. Not integrated.";
  let status = "unavailable", reason = "Legacy record has no observations";
  const attempt = randomBytes(16).toString("hex");
  let claim: ReturnType<typeof acquireNamedWorkspace>["claim"] | undefined;
  try {
    try { claim = acquireNamedWorkspace({ cwd: root, name: input.workspace, access: "review", attempt, session: join(root, `.pi-check-status-${attempt}`) }).claim; }
    catch (e) { if (e instanceof WorkspaceOwnerConflict) reason = "Conflicting or uncertain managed owner"; else throw e; }
    if (claim && record.version === 2) {
      const o = record.observations;
      if (record.evidence !== "complete" || record.cleanup !== "settled") reason = "Check evidence or cleanup is incomplete or uncertain";
      else if (o.afterConfig?.state === "unavailable") reason = o.afterConfig.reason;
      else if (o.before?.state !== "available" || o.after?.state !== "available" || o.afterConfig?.state !== "available") reason = "Check observations or configuration unavailable";
      else if (o.before.digest !== o.after.digest || record.configHash !== o.afterConfig.hash) { status = "changed-during-check"; reason = "Workspace or trusted configuration changed during check"; }
      else {
        const current = observeWorkspace(identity.workspace.path);
        const config = observeConfig(root, record.check);
        if (current.state !== "available") reason = `Current observation unavailable: ${current.reason}`;
        else if (config.state === "unavailable") reason = config.reason;
        else if (current.digest !== o.after.digest || config.hash !== o.afterConfig.hash) { status = "stale"; reason = "Workspace or trusted configuration changed since check"; }
        else { status = "observed-match"; reason = "Before, after and current observations match"; }
      }
    }
  } finally { if (claim) releaseWorkspaceClaim(claim); }
  return { ...record, recordPath, freshness: { status, reason, at, advisory }, integrated: false };
}

function groupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch (e: any) { if (e.code === "ESRCH") return false; throw e; }
}
const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export async function runHostCheck(input: { ctx: { cwd: string; isProjectTrusted?: () => boolean }; cwd?: string; workspace: string; check: string; signal?: AbortSignal }) {
  if (process.env.PI_SUBAGENT === "1") throw new Error("Host checks are parent-only");
  if (process.platform === "win32" || typeof process.kill !== "function") throw new Error("Host checks require POSIX process groups");
  const root = assertCheckTrust(input.ctx, input.cwd ?? input.ctx.cwd);
  let config: ReturnType<typeof readConfig>;
  try { config = readConfig(root, input.check); }
  catch (cause) {
    const message = cause instanceof Error && /^(Invalid check name|Invalid host check|Host check .*not configured|Unsafe host check|Safe host check)/.test(cause.message) ? cause.message : "missing, malformed, or unreadable";
    throw new Error(`Cannot load trusted host checks from ${join(root, ".pi", "subagent-checks.json")}: ${message}`, { cause });
  }
  if (!config.definition) throw new Error("Host check definition unavailable");
  if (input.signal?.aborted) throw new Error("Host check cancelled before acquisition");
  const attempt = randomBytes(16).toString("hex");
  // Session is an identity, not a child session; the parent directory already exists.
  const session = join(root, `.pi-check-${attempt}`);
  const { workspace, claim } = acquireNamedWorkspace({ cwd: root, name: input.workspace, access: "write", attempt, session });
  let release = true, runDir = "", logFd: number | undefined;
  try {
    const requested = resolve(workspace.path, config.definition.cwd), cwd = realpathSync(requested);
    const rel = relative(workspace.path, cwd);
    if (rel.startsWith("..") || isAbsolute(rel) || !lstatSync(cwd).isDirectory()) throw new Error("Host check cwd escapes the retained workspace");
    // Reject symlinks even if their destination remains inside the workspace.
    if (requested !== cwd) throw new Error("Host check cwd contains a symlink");
    runDir = join(claim.directory, `check-${attempt}`); mkdirSync(runDir, { mode: 0o700 }); syncDir(claim.directory);
    const recordPath = join(runDir, "record.json"), logPath = join(runDir, "output.log");
    logFd = openSync(logPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); syncDir(runDir);
    const started = Date.now();
    const record: any = { version: 2, observations: { policy: observationPolicy, before: observeWorkspace(workspace.path), after: null, afterConfig: null }, attempt, workspace: input.workspace, branch: workspace.branch, path: workspace.path, check: input.check, command: config.definition.command, cwd, timeoutMs: config.definition.timeoutMs, configPath: config.configPath, configHash: config.configHash, startedAt: new Date(started).toISOString(), logPath, outcome: "running", pid: null, commandPid: null, exitCode: null, signal: null, durationMs: null, truncated: false, execution: "not-started", cleanup: "pending", evidence: "complete" };
    // Reserve bounded space for final state and diagnostics before any process starts.
    if (Buffer.byteLength(JSON.stringify(record)) + 4096 > 65536) throw new Error("Host check record would exceed the durable record limit");
    publish(recordPath, record);
    if (input.signal?.aborted) { record.outcome = "cancelled"; record.cleanup = "not-needed"; record.durationMs = Date.now() - started; fsyncSync(logFd); publish(recordPath, record); release = true; return { ...record, recordPath }; }
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR"]) if (process.env[key] !== undefined) env[key] = process.env[key];
    // Keep the group leader alive until cleanup, so its PID cannot be recycled
    // between observing the command exit and signalling the owned group.
    const supervisor = `const {spawn}=require('node:child_process');process.on('SIGTERM',()=>{});process.send?.({type:'ready'});process.on('message',m=>{if(!m||m.type!=='start')return;const p=spawn(m.command[0],m.command.slice(1),{stdio:['ignore','inherit','inherit']});p.on('spawn',()=>process.send?.({type:'started',pid:p.pid}));p.on('error',e=>process.send?.({type:'error',code:e.code}));p.on('exit',(code,signal)=>process.send?.({type:'exit',code,signal}));});`;
    const child = spawn(process.execPath, ["-e", supervisor], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    if (!child.pid) {
      const error = await new Promise<any>(resolve => { const timer = setTimeout(() => resolve({ code: "spawn-error-unreported" }), 2000); child.once("error", e => { clearTimeout(timer); resolve(e); }); });
      record.outcome = "failed"; record.execution = "spawn-failed"; record.cleanup = "not-needed"; record.spawnError = typeof error?.code === "string" ? error.code.slice(0, 80) : "spawn-error"; record.durationMs = Date.now() - started;
      fsyncSync(logFd); publish(recordPath, record); return { ...record, recordPath };
    }
    release = false;
    let bytes = 0, logError: unknown, spawnError: any, closed = false, ready = false, commandDone = false, terminating = false, exitCode: number | null = null, exitSignal: NodeJS.Signals | null = null;
    const log = (chunk: Buffer) => { try { const n = Math.min(chunk.length, 1048576 - bytes); if (n > 0) { let off = 0; while (off < n) { const written = writeSync(logFd!, chunk, off, n - off); if (written <= 0) throw new Error("Host check log write made no progress"); off += written; } bytes += n; } if (n < chunk.length) record.truncated = true; } catch (e) { logError = e; } };
    child.stdout!.on("data", log); child.stderr!.on("data", log);
    child.on("error", e => { spawnError = e; });
    child.on("message", (message: any) => { if (message?.type === "ready") { ready = true; } else if (message?.type === "started") { record.commandPid = message.pid; } else if (message?.type === "exit") { exitCode = message.code; exitSignal = message.signal; commandDone = true; } else if (message?.type === "error") { spawnError = { code: message.code }; commandDone = true; } });
    child.on("exit", () => { if (!commandDone && !terminating) spawnError ??= { code: "supervisor-exited" }; });
    child.on("close", () => { closed = true; });
    record.pid = child.pid ?? null;
    let reason: "cancelled" | "timed-out" | undefined;
    const abort = () => { reason ??= "cancelled"; };
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    const timeout = setTimeout(() => { reason ??= "timed-out"; }, config.definition.timeoutMs);
    let uncertain = false, dispatchUncertain = false, dispatched = false, startupError: string | undefined, phase = "publish";
    try {
      try { publish(recordPath, record); } catch (error: any) { const cause = typeof error?.code === "string" ? error.code.slice(0, 40) : typeof error?.message === "string" ? error.message.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120) : "unknown error"; startupError = `supervisor identity publication failed (${cause})`; }
      const readyDeadline = Date.now() + 2000;
      while (!ready && !spawnError && !reason && !startupError && Date.now() < readyDeadline) await delay(20);
      if (!ready && !reason && !startupError) startupError = `supervisor readiness failed (${typeof spawnError?.code === "string" ? spawnError.code.slice(0, 40) : "deadline exceeded"})`;
      if (!reason && !spawnError && !startupError) { record.execution = "running"; dispatched = true; child.send({ type: "start", command: config.definition.command }, e => { if (e) { spawnError = e; dispatchUncertain = true; } }); }
      while (!startupError && !spawnError && !commandDone && !reason && !logError) await delay(20);
      if (dispatched && spawnError && !commandDone && !reason) dispatchUncertain = true;
      phase = "terminate"; terminating = true;
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGTERM"); } catch (e: any) { if (e.code !== "ESRCH") uncertain = true; }
        await delay(100);
        // The unreaped supervisor pins the process-group ID until this signal.
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(-child.pid, "SIGKILL"); } catch (e: any) { if (e.code !== "ESRCH") uncertain = true; }
        } else if (dispatched) { uncertain = true; record.diagnostic = "supervisor exited before kill"; }
      } else if (child.pid && dispatched) { uncertain = true; record.diagnostic = "supervisor already exited"; }
      phase = "reap supervisor";
      const reapDeadline = Date.now() + 1000;
      while (child.exitCode === null && child.signalCode === null && Date.now() < reapDeadline) await delay(20);
      if (child.exitCode === null && child.signalCode === null) { uncertain = true; record.diagnostic = "supervisor did not exit"; }
      phase = "probe";
      if (child.pid) {
        const deadline = Date.now() + 1000;
        while (Date.now() < deadline && groupExists(child.pid)) await delay(25);
        if (groupExists(child.pid)) { uncertain = true; record.diagnostic = "group still exists"; }
      }
      const closeDeadline = Date.now() + 1000;
      while (!closed && Date.now() < closeDeadline) await delay(20);
      if (!closed) { uncertain = true; record.diagnostic = "supervisor pipes did not close"; child.stdout!.destroy(); child.stderr!.destroy(); child.unref(); }
    } catch (error: any) { uncertain = true; record.diagnostic = `cleanup ${phase} error: ${error?.code ?? error?.message ?? "unknown"}`; child.stdout!.destroy(); child.stderr!.destroy(); child.unref(); }
    finally { clearTimeout(timeout); input.signal?.removeEventListener("abort", abort); }
    record.exitCode = exitCode; record.signal = exitSignal; record.durationMs = Date.now() - started;
    try { fsyncSync(logFd); } catch (error) { logError ??= error; }
    try { closeSync(logFd); logFd = undefined; } catch (error) { logFd = undefined; logError ??= error; }
    record.execution = !dispatched ? "not-started" : dispatchUncertain ? "unknown" : spawnError && commandDone ? "spawn-failed" : commandDone ? "exited" : reason || logError ? "interrupted" : "unknown";
    record.cleanup = uncertain ? "uncertain" : "settled";
    record.evidence = logError || startupError ? "incomplete" : "complete";
    record.outcome = uncertain || dispatchUncertain || logError ? "uncertain" : startupError ? "failed" : reason ?? (spawnError || exitCode !== 0 ? "failed" : "passed");
    if (startupError) record.startupError = startupError;
    if (logError) { const e = logError as any; const cause = typeof e?.code === "string" ? e.code.slice(0, 40) : typeof e?.message === "string" ? e.message.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120) : "unknown error"; record.logError = `output.log write or flush failed (${cause}); output may be incomplete`; }
    if (spawnError) record.spawnError = typeof spawnError.code === "string" ? spawnError.code.slice(0, 80) : "spawn-error";
    if (!uncertain && !dispatchUncertain) {
      record.observations.after = observeWorkspace(workspace.path);
      record.observations.afterConfig = observeConfig(root, input.check);
    }
    publish(recordPath, record);
    if (JSON.stringify(readHostCheckRecord(recordPath)) !== JSON.stringify(record)) throw new Error("Host check record readback mismatch");
    release = !uncertain && !dispatchUncertain;
    return { ...record, recordPath };
  } catch (cause) {
    // Established non-dispatch is safe to release even if partial evidence remains.
    // Once a supervisor PID exists, failures retain ownership unless settlement is proven.
    const detail = cause instanceof Error && /^(Host check cwd |Host check record would exceed)/.test(cause.message) ? `: ${cause.message}` : "";
    throw new Error(`Host check ${input.check} could not complete${detail}; inspect ${runDir || claim.directory}; ownership ${release ? "released if possible" : "retained"}`, { cause });
  } finally {
    if (logFd !== undefined) closeSync(logFd);
    if (release) releaseWorkspaceClaim(claim);
  }
}
