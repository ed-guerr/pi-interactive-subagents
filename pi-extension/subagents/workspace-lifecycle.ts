import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writePrivateGuidance } from "./session.ts";
import { allocateWorkspace, validateWorkspaceSession, type WorkspaceBinding, type WorkspaceSessionBinding } from "./workspaces.ts";

/** Coordination only: a numeric pane exit is not descendant or OS isolation. */
export type WorkspaceAccess = "write" | "review";
export interface WorkspaceClaim { version: 1; directory: string; name: string; access: WorkspaceAccess; attempt: string; session: string }
interface Identity { version: 1; name: string; common: string; workspace: WorkspaceBinding }
interface State { version: 1; claims: WorkspaceClaim[] }
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function privateDir(path: string) {
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) || (typeof process.getuid === "function" && s.uid !== process.getuid())) throw new Error(`Unsafe workspace coordination directory: ${path}`);
}
function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function ensureDir(path: string) {
  let created = false;
  try { mkdirSync(path, { mode: 0o700 }); created = true; } catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  privateDir(path);
  if (created) syncDirectory(dirname(path));
}
function readPrivate(path: string): any {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error("Safe workspace state reads unavailable");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 || st.size > 65536 || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw new Error(`Unsafe workspace state: ${path}`);
    const text = readFileSync(fd, "utf8"), after = fstatSync(fd);
    if (Buffer.byteLength(text) !== st.size || st.size !== after.size || st.mtimeMs !== after.mtimeMs || st.ctimeMs !== after.ctimeMs) throw new Error(`Workspace state changed: ${path}`);
    return JSON.parse(text);
  } finally { closeSync(fd); }
}
function keys(value: any, expected: string[]) { return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === expected.sort().join(","); }
function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  try { return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, env, timeout: 15000, maxBuffer: 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch { throw new Error(`Cannot validate managed workspace Git ${args[0]}; inspect retained worktree and repository`); }
}
function commonFor(cwd: string) {
  const root = realpathSync(git(cwd, "rev-parse", "--show-toplevel"));
  if (root !== realpathSync(cwd)) throw new Error("Managed workspace reuse requires original repository root as cwd");
  return { root, common: realpathSync(resolve(root, git(root, "rev-parse", "--git-common-dir"))) };
}
function namesDir(common: string) {
  const managed = join(common, "pi-managed-workspaces"); ensureDir(managed);
  const names = join(managed, "names"); ensureDir(names); return names;
}
function validClaim(c: any, directory: string, name: string): c is WorkspaceClaim {
  if (!keys(c, ["version", "directory", "name", "access", "attempt", "session"]) || c.version !== 1 || c.directory !== directory || c.name !== name || (c.access !== "write" && c.access !== "review") || typeof c.attempt !== "string" || !/^[a-f0-9]{32}$/.test(c.attempt) || typeof c.session !== "string" || !c.session.startsWith("/") || c.session.length > 4096 || /[\x00-\x1f\x7f]/.test(c.session)) return false;
  try { return c.session === join(realpathSync(dirname(c.session)), basename(c.session)); } catch { return false; }
}
function readState(directory: string, name: string): State {
  const s = readPrivate(join(directory, "state.json"));
  if (!keys(s, ["version", "claims"]) || s.version !== 1 || !Array.isArray(s.claims) || s.claims.length > 128 || !s.claims.every((c: unknown) => validClaim(c, directory, name)) || new Set(s.claims.map((c: WorkspaceClaim) => c.attempt)).size !== s.claims.length || new Set(s.claims.map((c: WorkspaceClaim) => c.session)).size !== s.claims.length || (s.claims.some((c: WorkspaceClaim) => c.access === "write") && s.claims.length !== 1)) throw new Error(`Invalid workspace ownership state; inspect ${directory}`);
  return s;
}
class WorkspaceMutationUncertain extends Error {}
function atomicState(directory: string, state: State) {
  try {
    const temp = join(directory, `.state-${randomBytes(16).toString("hex")}`);
    writePrivateGuidance(temp, JSON.stringify(state));
    renameSync(temp, join(directory, "state.json"));
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (cause) { throw new WorkspaceMutationUncertain(`Workspace state mutation uncertain; lock retained at ${directory}`, { cause }); }
}
function locked<T>(directory: string, f: () => T): T {
  privateDir(directory);
  const lock = join(directory, "lock");
  try { mkdirSync(lock, { mode: 0o700 }); } catch (cause) { throw new Error(`Workspace ownership lock busy or abandoned; inspect ${lock}`, { cause }); }
  let error: unknown;
  try { return f(); } catch (e) { error = e; throw e; }
  finally { if (!(error instanceof WorkspaceMutationUncertain)) { try { rmdirSync(lock); } catch (e) { if (!error) throw e; console.error(`Workspace lock cleanup failed: ${lock}`); } } }
}
function readIdentity(directory: string, name: string, common: string, root?: string): Identity {
  privateDir(directory);
  const value = readPrivate(join(directory, "identity.json"));
  if (!keys(value, ["version", "name", "common", "workspace"]) || value.version !== 1 || value.name !== name || value.common !== common || !value.workspace || value.workspace.version !== 1 || (root && value.workspace.source !== root) || value.workspace.recordPath !== join(common, "pi-managed-workspaces", "records", `${value.workspace.branch?.slice("pi-workspace/".length)}.json`) || !/^pi-workspace\/[a-f0-9]{32}$/.test(value.workspace.branch) || value.workspace.path !== join(common, "pi-managed-workspaces", "worktrees", value.workspace.branch.slice("pi-workspace/".length))) throw new Error(`Invalid workspace identity; inspect ${directory}`);
  if (!keys(value.workspace, ["version", "source", "head", "path", "branch", "recordPath", "parentSession", "attempt"]) || typeof value.workspace.source !== "string" || typeof value.workspace.head !== "string" || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value.workspace.head) || typeof value.workspace.parentSession !== "string" || !value.workspace.parentSession.startsWith("/") || !/^[a-f0-9]{32}$/.test(value.workspace.attempt) || JSON.stringify(readPrivate(value.workspace.recordPath)) !== JSON.stringify(value.workspace)) throw new Error(`Workspace allocation identity mismatch; inspect ${directory}`);
  const original = readPrivate(`${value.workspace.recordPath}.binding`) as WorkspaceSessionBinding;
  validateWorkspaceSession(original);
  if (JSON.stringify(original.workspace) !== JSON.stringify(value.workspace)) throw new Error(`Workspace original binding mismatch; inspect ${directory}`);
  if (realpathSync(value.workspace.path) !== value.workspace.path || realpathSync(resolve(value.workspace.path, git(value.workspace.path, "rev-parse", "--git-common-dir"))) !== common || git(value.workspace.path, "rev-parse", "--show-toplevel") !== value.workspace.path || git(value.workspace.path, "symbolic-ref", "--short", "HEAD") !== value.workspace.branch || git(value.workspace.path, "rev-parse", "--verify", `refs/heads/${value.workspace.branch}`) !== git(value.workspace.path, "rev-parse", "HEAD")) throw new Error(`Workspace path or branch identity mismatch; inspect ${directory}`);
  const entries = git(value.workspace.source, "worktree", "list", "--porcelain", "-z").split("\0\0");
  const matching = entries.filter(entry => { const fields = entry.split("\0"); return fields.includes(`worktree ${value.workspace.path}`) && fields.includes(`branch refs/heads/${value.workspace.branch}`) && !fields.includes("prunable"); });
  if (matching.length !== 1) throw new Error(`Workspace is not registered at its retained path and branch; inspect ${directory}`);
  return value;
}
export async function createNamedWorkspace(input: { cwd: string; parentSession: string; attempt: string; name?: string; session: string }): Promise<{ workspace: WorkspaceBinding; claim: WorkspaceClaim }> {
  const name = input.name ?? `workspace-${randomBytes(12).toString("hex")}`;
  if (!idPattern.test(name)) throw new Error("Workspace name must be a simple identifier of at most 64 characters");
  const { root, common } = commonFor(input.cwd), directory = join(namesDir(common), name);
  try { mkdirSync(directory, { mode: 0o700 }); } catch (cause) { throw new Error(`Workspace name already exists or cannot be reserved: ${name}; inspect retained identity`, { cause }); }
  syncDirectory(dirname(directory));
  // An incomplete directory is a durable refusal, never an invitation to retry.
  let workspace: WorkspaceBinding | undefined;
  try {
    workspace = await allocateWorkspace({ cwd: root, parentSession: input.parentSession, attempt: input.attempt });
    const claim: WorkspaceClaim = { version: 1, directory, name, access: "write", attempt: input.attempt, session: input.session };
    if (!validClaim(claim, directory, name)) throw new Error("Invalid workspace initial owner");
    writePrivateGuidance(join(directory, "identity.json"), JSON.stringify({ version: 1, name, common, workspace } satisfies Identity));
    writePrivateGuidance(join(directory, "state.json"), JSON.stringify({ version: 1, claims: [claim] } satisfies State));
    return { workspace, claim };
  } catch (cause) {
    throw new Error(`Workspace ${name} reservation retained at ${directory}${workspace ? `; worktree ${workspace.path}, branch ${workspace.branch}` : ""}. Inspect before any retry or integration`, { cause });
  }
}
export class WorkspaceOwnerConflict extends Error {}

/** Validate the retained identity and state without adopting or altering ownership. */
export function inspectNamedWorkspace(cwd: string, name: string): { workspace: WorkspaceBinding; directory: string } {
  if (!idPattern.test(name)) throw new Error("Invalid workspace name");
  const { root, common } = commonFor(cwd), directory = join(namesDir(common), name);
  return locked(directory, () => {
    const identity = readIdentity(directory, name, common, root);
    readState(directory, name);
    return { workspace: identity.workspace, directory };
  });
}

export function acquireNamedWorkspace(input: { cwd: string; name: string; access: WorkspaceAccess; attempt: string; session: string }): { workspace: WorkspaceBinding; claim: WorkspaceClaim } {
  if (!idPattern.test(input.name) || !["write", "review"].includes(input.access)) throw new Error("Invalid workspace name or access");
  const { root, common } = commonFor(input.cwd), directory = join(namesDir(common), input.name);
  return locked(directory, () => {
    const identity = readIdentity(directory, input.name, common, root), state = readState(directory, input.name);
    const claim: WorkspaceClaim = { version: 1, directory, name: input.name, access: input.access, attempt: input.attempt, session: input.session };
    if (!validClaim(claim, directory, input.name)) throw new Error("Invalid workspace owner identity");
    if (state.claims.length >= 128 || state.claims.some(c => c.attempt === claim.attempt || c.session === claim.session || c.access === "write") || (input.access === "write" && state.claims.length)) throw new WorkspaceOwnerConflict(`Workspace ${input.name} has conflicting or uncertain owners; inspect ${directory}`);
    state.claims.push(claim); atomicState(directory, state); return { workspace: identity.workspace, claim };
  });
}
export function releaseWorkspaceClaim(claim: WorkspaceClaim): void {
  if (!validClaim(claim, claim.directory, claim.name)) throw new Error("Invalid workspace claim");
  locked(claim.directory, () => {
    const state = readState(claim.directory, claim.name), i = state.claims.findIndex(c => c.attempt === claim.attempt);
    if (i < 0 || JSON.stringify(state.claims[i]) !== JSON.stringify(claim)) throw new Error("Workspace claim owner mismatch; retain and inspect");
    state.claims.splice(i, 1); atomicState(claim.directory, state);
  });
}
function extensionHash(loadout: any, resolveTool: (tool: string) => string | undefined): string {
  if (typeof loadout?.toolAllowlist !== "string" || !loadout.toolAllowlist) throw new Error("Managed workspace requires a restricted original loadout");
  return digest(JSON.stringify(loadout.toolAllowlist.split(",").map((tool: string) => { const path = resolveTool(tool); return [tool, path && existsSync(path) ? path : null]; })));
}
export function assertReviewTools(loadout: { toolAllowlist?: string | null }, resolveTool: (tool: string) => string | undefined): void {
  const tools = loadout.toolAllowlist?.split(",").map(tool => tool.trim());
  if (!tools?.length || tools.some(tool => !["read", "grep", "find", "ls", "ask_question"].includes(tool))) throw new Error("Workspace review requires only read, grep, find, ls and ask_question tools");
  if (tools.some(tool => resolveTool(tool) !== undefined)) throw new Error("Workspace review refuses custom tool extension resolution");
}
function sessionHeaderHash(session: string, workspace: WorkspaceBinding): string {
  let fd: number | undefined;
  try {
    fd = openSync(session, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    const buffer = Buffer.alloc(65537), n = readSync(fd, buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, n).indexOf(10);
    if (end < 0 || end > 65536) throw new Error("missing or oversized header");
    const raw = buffer.subarray(0, end).toString("utf8"), header = JSON.parse(raw);
    if (header.type !== "session" || header.version !== 3 || typeof header.id !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(header.id) || header.cwd !== workspace.path || typeof header.timestamp !== "string" || !Number.isFinite(Date.parse(header.timestamp))) throw new Error("invalid header");
    const after = fstatSync(fd);
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) throw new Error("session changed while reading");
    return digest(raw);
  } catch (cause) { throw new Error(`Managed workspace session header unavailable or invalid: ${session}; inspect retained session`, { cause }); }
  finally { if (fd !== undefined) closeSync(fd); }
}
/** An immutable session marker pins the actual header, binding, loadout and extension resolution. */
export function bindLifecycleSession(claim: WorkspaceClaim, workspace: WorkspaceBinding, loadout: unknown, resolveTool: (tool: string) => string | undefined) {
  if (claim.access === "review") assertReviewTools(loadout as any, resolveTool);
  writePrivateGuidance(`${claim.session}.workspace-lifecycle.json`, JSON.stringify({ version: 1, directory: claim.directory, name: claim.name, access: claim.access, workspace, sessionHeaderHash: sessionHeaderHash(claim.session, workspace), loadoutHash: digest(JSON.stringify(loadout)), extensionHash: extensionHash(loadout, resolveTool) }));
}
export function readLifecycleSession(session: string, workspace: WorkspaceBinding, loadout: unknown, resolveTool: (tool: string) => string | undefined): { name: string; access: WorkspaceAccess; cwd: string } {
  const value = readPrivate(`${session}.workspace-lifecycle.json`);
  if (!keys(value, ["version", "directory", "name", "access", "workspace", "sessionHeaderHash", "loadoutHash", "extensionHash"]) || value.version !== 1 || !idPattern.test(value.name) || !["write", "review"].includes(value.access) || JSON.stringify(value.workspace) !== JSON.stringify(workspace) || value.sessionHeaderHash !== sessionHeaderHash(session, workspace) || value.loadoutHash !== digest(JSON.stringify(loadout)) || value.extensionHash !== extensionHash(loadout, resolveTool) || typeof value.directory !== "string" || value.directory !== join(dirname(dirname(workspace.recordPath)), "names", value.name)) throw new Error("Managed workspace session identity or loadout mismatch; inspect retained records");
  if (value.access === "review") assertReviewTools(loadout as any, resolveTool);
  return { name: value.name, access: value.access, cwd: workspace.source };
}
