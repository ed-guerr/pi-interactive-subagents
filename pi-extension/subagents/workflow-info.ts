import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertCheckTrust } from "./host-checks.ts";

/** Metadata-only presence probe avoids reading configuration before trust. */
export function workflowState(ctx: { cwd: string; isProjectTrusted?: () => boolean }, selected: string): { status: "absent" | "disabled" | "enabled"; root?: string } {
  try { lstatSync(join(ctx.cwd, ".pi", "subagent-workflow.json")); }
  catch (error: any) { if (error?.code === "ENOENT") return { status: "absent" }; throw new Error(`Cannot inspect workflow configuration: ${error?.code || "unavailable"}; stop and fix project access`); }
  const root = assertCheckTrust(ctx, selected);
  return { status: readWorkflowOptIn(root), root };
}

const START = "<!-- managed-workflow-policy:start -->", END = "<!-- managed-workflow-policy:end -->";
export function workflowPrompt(systemPrompt: string, ctx: { cwd: string; isProjectTrusted?: () => boolean }): string | undefined {
  let policy = "";
  try {
    const state = workflowState(ctx, ctx.cwd);
    if (state.status === "enabled") policy = `Managed workflow is explicitly enabled for this trusted project. For requested code changes using a subagent, first call subagent_workspace_info; stop and explain blockers if not ready, never fall back to writing in the source checkout. Choose an implementation-capable role (not merely a compatible write claim), and always specify explicit cwd equal to the discovery root. For a first change create a named managed workspace. For a subsequent revision to known retained work, preserve its uncommitted changes in the same named workspace: use original-loadout resume of the original child, or a compatible named write reuse. Create a new workspace only when explicitly requested; never replace or retry uncertain ownership or identity, stop and explain instead. A launch or resume acknowledgement is not completion: end your turn and await the matching automatic completion. Do not poll subagent_status or other tools for completion. Make no review or check calls until matching automatic completion confirms the relevant attempt; a refusal or uncertainty is not completion. After the completed retained edit, obtain scoped read-only git status and diff for the retained worktree, then start read-only review with that context using a compatible reviewer, workspace mode reuse, access review, the same named workspace and explicit root cwd. Ask the reviewer to read actual files independently and disclose unavailable evidence and limits; do not widen reviewer tools. End your turn and await matching review automatic completion. Only then, while the workspace is quiescent, inspect the OLD historical check using subagent_check_status before relying on it; use the same historical check attempt, and treat stale or unavailable as not a pass. Next run the current configured check using subagent_check, then inspect the NEW check attempt with subagent_check_status. Do not batch any freshness inspection with starting or resuming a child or with an active review. If a known active review completes, a read-only status observation may be made once with that changed precondition; do not replay a mutation or check. If ownership remains uncertain or unavailable, stop and report it; never clear claims. Report child outcome, review, check outcome, advisory freshness, retained workspace path/branch and integration separately. Never integrate without explicit authority; do not automatically fix, merge, retry or clean retained work. Obey user scope and permissions.`;
  } catch (error: any) { policy = `Managed workflow configuration is present but unavailable: ${error?.message || "trust or configuration unavailable"}. Stop and ask the user to resolve it; do not fall back to source-checkout writing.`; }
  const escaped = systemPrompt.replace(/\n{0,2}<!-- managed-workflow-policy:start -->[\s\S]*?<!-- managed-workflow-policy:end -->/g, "");
  if (!policy) return escaped === systemPrompt ? undefined : escaped;
  return `${escaped}\n\n${START}\n${policy}\n${END}`;
}

/** Read only after the caller has established same-root project trust. */
export function readWorkflowOptIn(root: string): "enabled" | "disabled" | "absent" {
  const dir = join(root, ".pi"), path = join(dir, "subagent-workflow.json");
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe .pi directory");
    if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error("Safe configuration reads unavailable");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.nlink !== 1 || before.size > 65536) throw new Error("Unsafe workflow configuration");
      const data = readFileSync(fd), after = fstatSync(fd);
      if (data.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("Workflow configuration changed while reading");
      const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
      if (!doc || typeof doc !== "object" || Array.isArray(doc) || Object.keys(doc).sort().join(",") !== "enabled,version" || doc.version !== 1 || typeof doc.enabled !== "boolean") throw new Error("Invalid or unsupported workflow configuration");
      return doc.enabled ? "enabled" : "disabled";
    } finally { closeSync(fd); }
  } catch (error: any) {
    if (error?.code === "ENOENT") return "absent";
    throw new Error(`Cannot read .pi/subagent-workflow.json: ${error instanceof SyntaxError ? "malformed JSON" : error?.code || error?.message || "unavailable"}; fix the configuration before using managed workflow`, { cause: error });
  }
}
