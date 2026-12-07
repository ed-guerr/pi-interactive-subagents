import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writePrivateGuidance } from "./session.ts";

/** B1 records are immutable allocation intents; their existence is not evidence of child completion. */
export interface WorkspaceBinding {
  version: 1;
  source: string;
  head: string;
  path: string;
  branch: string;
  recordPath: string;
  parentSession: string;
  attempt: string;
}

export interface WorkspaceSessionBinding {
  version: 1;
  workspace: WorkspaceBinding;
  childSession: string;
}

function readPrivateRecord(path: string): unknown {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error("Safe workspace record reads unavailable");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 65536 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error(`Unsafe workspace record: ${path}`);
    const text = readFileSync(fd, "utf8");
    if (Buffer.byteLength(text) !== stat.size) throw new Error(`Workspace record changed: ${path}`);
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error(`Workspace record changed: ${path}`);
    return JSON.parse(text);
  } finally { closeSync(fd); }
}

function workspaceLocatorPath(session: string): string {
  if (typeof session !== "string" || !isAbsolute(session)) throw new Error("Invalid workspace session reference");
  return join(realpathSync(dirname(session)), `${basename(session)}.workspace.json`);
}

/** Refuse a managed session even when mutable registry/loadout markers vanished. */
export function refuseWorkspaceResume(session: string): void {
  const path = workspaceLocatorPath(session);
  const lifecycle = `${join(realpathSync(dirname(session)), basename(session))}.workspace-lifecycle.json`;
  try { lstatSync(lifecycle); }
  catch (cause: any) {
    if (cause?.code !== "ENOENT") throw new Error(`Managed workspace resume refused: cannot inspect ${lifecycle}`, { cause });
    // Absence of this marker is not proof of unmanaged status; check the B1 locator too.
    return refuseWithoutLifecycle(path);
  }
  throw new Error(`Managed workspace resume refused: retained lifecycle marker ${lifecycle}; inspect original loadout and records`);
}

function refuseWithoutLifecycle(path: string): void {
  let record: unknown;
  try { record = readPrivateRecord(path); }
  catch (cause: any) {
    if (cause?.code === "ENOENT") return;
    throw new Error(`Managed workspace resume refused: invalid session locator ${path}; inspect retained records`, { cause });
  }
  try {
    const binding = record as WorkspaceSessionBinding;
    if (workspaceLocatorPath(binding.childSession) !== path) throw new Error("Session locator identity mismatch");
    validateWorkspaceSession(binding);
    throw new Error(`Managed workspace resume is not supported; retain and inspect ${binding.workspace.path}; original checkout was not integrated`);
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("Managed workspace resume is not supported")) throw cause;
    throw new Error(`Managed workspace resume refused: invalid or inconsistent session locator ${path}; inspect retained records`, { cause });
  }
}

/** Check both immutable records at the dispatch boundary. */
export function validateWorkspaceSession(binding: WorkspaceSessionBinding): void {
  if (!binding || binding.version !== 1 || typeof binding.childSession !== "string" || !binding.childSession.trim() || !binding.workspace || binding.workspace.version !== 1) throw new Error("Invalid workspace session binding");
  const workspace = binding.workspace;
  const original = readPrivateRecord(`${workspace.recordPath}.binding`) as WorkspaceSessionBinding;
  if (JSON.stringify(readPrivateRecord(workspace.recordPath)) !== JSON.stringify(workspace) || !original || original.version !== 1 || JSON.stringify(original.workspace) !== JSON.stringify(workspace) || typeof original.childSession !== "string" || JSON.stringify(readPrivateRecord(workspaceLocatorPath(original.childSession))) !== JSON.stringify(original) || JSON.stringify(readPrivateRecord(workspaceLocatorPath(binding.childSession))) !== JSON.stringify(binding)) throw new Error(`Workspace binding mismatch; inspect ${workspace.recordPath}`);
}

/** Persist and verify the exact session association before any backend dispatch. */
export function bindWorkspaceSession(workspace: WorkspaceBinding, childSession: string): WorkspaceSessionBinding {
  if (typeof childSession !== "string" || !childSession.trim()) throw new Error("Workspace binding requires a child session");
  const record = readPrivateRecord(workspace.recordPath);
  if (JSON.stringify(record) !== JSON.stringify(workspace)) throw new Error(`Workspace allocation record mismatch; inspect ${workspace.recordPath}`);
  const binding: WorkspaceSessionBinding = { version: 1, workspace, childSession };
  const path = `${workspace.recordPath}.binding`;
  writePrivateGuidance(path, JSON.stringify(binding) + "\n");
  writePrivateGuidance(workspaceLocatorPath(childSession), JSON.stringify(binding) + "\n");
  validateWorkspaceSession(binding);
  return binding;
}

/** Add a session locator without replacing the immutable original association. */
export function bindWorkspaceReuseSession(workspace: WorkspaceBinding, childSession: string): WorkspaceSessionBinding {
  const original = readPrivateRecord(`${workspace.recordPath}.binding`) as WorkspaceSessionBinding;
  validateWorkspaceSession(original);
  if (JSON.stringify(original.workspace) !== JSON.stringify(workspace)) throw new Error("Workspace original binding mismatch");
  const binding: WorkspaceSessionBinding = { version: 1, workspace, childSession };
  writePrivateGuidance(workspaceLocatorPath(childSession), JSON.stringify(binding) + "\n");
  validateWorkspaceSession(binding);
  return binding;
}

function workspaceGit(cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_OPTIONAL_LOCKS = "0";
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
        cwd, env, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch (cause: any) {
      const operation = args[0];
      const code = typeof cause?.code === "string" ? cause.code : undefined;
      const signal = typeof cause?.signal === "string" && /^SIG[A-Z0-9]+$/.test(cause.signal) ? cause.signal : undefined;
      const status = Number.isInteger(cause?.status) ? cause.status : undefined;
      let detail: string;
      if (code === "ENOENT") detail = "executable not found (ENOENT); install or provide Git on PATH";
      else if (code === "EACCES" || code === "EPERM") detail = `permission denied (${code}); check executable and repository permissions`;
      else if (code === "ETIMEDOUT") detail = "timed out; inspect repository state before any retry";
      else if (signal) detail = `terminated by ${signal}; inspect repository state before any retry`;
      else if (status !== undefined) detail = `exited with status ${status}; inspect repository state and Git configuration`;
      else detail = "failed; inspect repository state and Git availability";
      // Process stderr/stdout can contain repository configuration or secrets.
      // Preserve raw spawn errors only when no process output was captured.
      const noOutput = !cause?.stdout?.length && !cause?.stderr?.length;
      const safeCause = noOutput && ["ENOENT", "EACCES", "EPERM", "ETIMEDOUT"].includes(code ?? "")
        ? cause : new Error(`Git ${operation}: ${detail}`);
      throw new Error(`Git ${operation} ${detail}`, { cause: safeCause });
    }
  };
  return git;
}

/** Shared, bounded read-only allocation preflight; does not refresh the index. */
export function inspectWorkspaceSource(inputCwd: string) {
  const cwd = realpathSync(inputCwd), git = workspaceGit(cwd);
  const root = realpathSync(git("rev-parse", "--show-toplevel"));
  if (cwd !== root) throw new Error("Managed workspace requires the repository root as cwd");
  // Local includes and filters can execute checkout processes; fsmonitor can
  // execute during status. Refuse these configurations without exposing values.
  const config = git("config", "--includes", "--show-scope", "--name-only", "--list");
  if (config.split("\n").some(line => /^(?:local|worktree)\s+(?:include(?:if)?\.|filter\.|core\.fsmonitor$|core\.sparsecheckout(?:cone)?$)/i.test(line))) throw new Error("Unsupported repository configuration for managed workspace (includes, filters, fsmonitor or sparse checkout)");
  const index = git("ls-files", "-v", "-z");
  if (index.split("\0").some(entry => entry && /^[a-zS] /.test(entry))) throw new Error("Unsafe index flags or sparse entries prevent managed workspace allocation");
  if (git("status", "--porcelain=v1", "--untracked-files=normal")) throw new Error("Managed workspace requires a clean repository, including untracked files");
  const head = git("rev-parse", "--verify", "HEAD^{commit}");
  const common = realpathSync(resolve(cwd, git("rev-parse", "--git-common-dir")));
  return { root, head, common };
}

export async function allocateWorkspace(input: { cwd: string; parentSession: string; attempt: string }): Promise<WorkspaceBinding> {
  for (const value of [input.cwd, input.parentSession, input.attempt]) {
    if (typeof value !== "string" || !value.trim()) throw new Error("Workspace allocation requires cwd and ownership identities");
  }
  const { root, head, common } = inspectWorkspaceSource(input.cwd);
  const git = workspaceGit(root);
  const id = randomBytes(16).toString("hex");
  const managed = join(common, "pi-managed-workspaces");
  const path = join(managed, "worktrees", id);
  const recordPath = join(managed, "records", `${id}.json`);
  const binding: WorkspaceBinding = { version: 1, source: root, head, path, branch: `pi-workspace/${id}`, recordPath, parentSession: input.parentSession, attempt: input.attempt };
  for (const directory of [managed, join(managed, "worktrees"), join(managed, "records")]) {
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error: any) { if (error?.code !== "EEXIST") throw error; }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error(`Unsafe workspace metadata directory: ${directory}`);
  }
  writePrivateGuidance(recordPath, JSON.stringify(binding) + "\n");
  try {
    git("worktree", "add", "-b", binding.branch, path, head);
  } catch (cause) {
    throw new Error(`Workspace allocation failed or is uncertain; retain and inspect ${recordPath} and ${path}`, { cause });
  }
  return binding;
}
