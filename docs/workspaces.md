# Managed workspaces (experimental)

## Opt-in parent workflow

In the trusted source repository root, explicitly create `.pi/subagent-workflow.json` containing `{"version":1,"enabled":true}` and configure `.pi/subagent-checks.json` below. Start a persistent parent session at that root in Rex. Then ask, for example: “Implement this change using a subagent, review it and verify it. Don't integrate it.” The parent receives workflow guidance on each turn and can call `subagent_workspace_info` to discover resolved compatible roles, checks and blockers. Bundled `implementer` and `reviewer` are model-neutral; project or global overrides may change their compatibility. Set `enabled` to `false` or remove the file to opt out. Ordinary delegation remains unchanged without opt-in.

Readiness requires a supported trusted-project API, matching source root, clean supported Git repository, persistent session, Rex, compatible roles and at least one configured check. Discovery distinguishes a managed write claim from implementation capability: an implementer must have the native `write` or `edit` tool; bash alone is not counted. Commit the two project configuration files or otherwise keep them out of the source checkout's nonignored untracked changes before allocating. Resolve reported blockers rather than falling back to source-checkout edits. A configured but unreadable, untrusted or unsupported opt-in stops the workflow. Natural-language implementation, retained revision, review, configured checks, stale-check reporting and missing-configuration refusal were observed with Pi 1.7/Rex. This is model-guided behavior, not guaranteed instruction-following across models; older SDK trust support and other backends are not certified. Managed coordination and freshness are cooperative, not OS isolation or an atomic guarantee; completion, review, check outcome, freshness and integration remain separate.

Use `workspace: { "mode": "new", "name": "feature" }` on a `subagent` request to create a separate Git worktree and branch at the selected repository's committed HEAD. Names are simple ASCII letters, digits, `_` or `-`, begin with a letter or digit, and are at most 64 characters. They are scoped to the Git common repository, not to the child display name. A repeated `new` name refuses; an unnamed `new` receives a generated, inspectable name. The selected cwd must be the repository root and clean, including nonignored untracked files, when creating a worktree.

After confirmed completion, `subagent_message` can resume the original managed child with its retained loadout and worktree. Alternatively a later `subagent` can use `workspace: { "mode": "reuse", "name": "feature" }` to work in that same worktree, including its dirty edits. The reuse cwd selects the original source repository root; the retained identity, original session binding, worktree and branch must still validate. A missing or altered identity refuses rather than creating a replacement. Legacy B1 work without a lifecycle record remains inspectable but cannot be automatically resumed or adopted.

For review, use `workspace: { "mode": "reuse", "name": "feature", "access": "review" }` with an explicitly restricted profile containing only built-in `read`, `grep`, `find`, `ls` and ordinary `ask_question` transport. Multiple managed reviews may share a quiescent workspace; a managed writer excludes all reviews and other writers. The default access is `write`. Managed children require native Pi, an explicitly restricted non-spawning tool profile and a new surface. Reuse and resume require the Rex numeric exit probe. Initial two-phase launches can still be made, but their ownership cannot be proven released and reuse remains fenced. Delegation limits and resume grants continue to apply; requests without `workspace` retain their normal behavior.

Claims are repository-scoped and coordinate participating managed processes only. A claim is released only for its matching attempt after a numeric exit probe confirms the managed pane program exited. Cancellation, a closed pane, a dead PID, a lost watcher, an uncertain backend dispatch, or a parent restart does not prove settlement. Claims and abandoned locks are never automatically stolen, aged out or deleted. Inspect the retained references and reconcile uncertainty manually; no automatic retry is attempted. Numeric parent exit does not prove descendant processes stopped. Managed coordination is not OS isolation and does not prevent external or unmanaged processes from modifying the worktree.

Launch status, completion and durable results identify the workspace name, access, path and branch. Completion is not verification or integration. Inspect the worktree and branch before deciding explicitly how to integrate. No merge, stash, setup hook, dependency installation, secret or ignored configuration copying, or automatic workspace cleanup occurs. New managed attempt results use envelope version 4 with a versioned workspace identity and `integrated: false`; B1 version 3 remains readable, and versions 1 and 2 remain the ordinary and structured-only formats.

For example, with appropriately restricted `implementer` and read-only `reviewer` roles already defined:

```typescript
subagent({ agent: "implementer", name: "edit-feature", task: "Implement the change", cwd: "<discovered source root>", workspace: { mode: "new", name: "feature" } });
// After confirmed completion, either resume edit-feature via subagent_message,
// or review the retained changes with a separate restricted role:
subagent({ agent: "reviewer", task: "Review the retained changes", cwd: "<discovered source root>", workspace: { mode: "reuse", name: "feature", access: "review" } });
// After the review has completed and ownership is released:
subagent_check({ workspace: "feature", check: "unit" });
subagent_check_status({ workspace: "feature", attempt: "<raw check attempt ID from output>" });
```

Configure and trust the check first as described below. Inspect its outcome, freshness, retained path, branch and diff before deciding whether to integrate; a review or check does not integrate it.

## Explicit host checks

A parent in a trusted Pi project session rooted at the original repository can call `subagent_check({ "workspace": "feature", "check": "unit" })`. Optional `cwd` may select only that same canonical session root; open and trust a parent at another root before checking its workspaces. Pi versions without the project-trust API are refused. Children cannot run this tool.

The original source root (not the retained worktree) supplies `.pi/subagent-checks.json`:

```json
{"version":1,"checks":{"unit":{"command":["node","--test","test/test.ts"],"cwd":".","timeoutMs":60000}}}
```

Names are simple identifiers. Commands are direct argv, not shell strings; cwd is a relative directory inside the worktree, without traversal or symlinks; timeout is 1–300000 ms. The configuration is trusted executable host code, not a sandbox. Only PATH, LANG, LC_ALL, TERM and TMPDIR are inherited when present; HOME, secrets and other environment variables are not passed. No setup or dependencies are copied. Check records and capped output logs are private local artifacts but can contain sensitive command output; inspect and handle them accordingly.

A check holds an exclusive managed write claim and conflicts with managed writers, reviews and checks. It records a historical outcome independently of agent completion and integration. Interrupted or uncertain ownership is retained for inspection, never automatically retried or cleared. Process-group cleanup is bounded and cannot guarantee settlement of descendants that escape the group. There is no automatic fixer, merge or workspace cleanup.

Take the raw 32-character lowercase hexadecimal check attempt ID from the model-facing `subagent_check` output (not a child attempt, `check-` prefix or artifact path). A trusted parent can call `subagent_check_status({ "workspace": "feature", "attempt": "<raw check attempt ID>" })` to inspect the historical outcome and an advisory point-in-time observation. `observed-match` means the before, after and inspection observations matched; it does **not** mean the check passed. `changed-during-check`, `stale` and `unavailable` are distinct. Legacy version 1 records remain readable with freshness unavailable. Inspection does not execute checks, integrate changes or resolve uncertain ownership.

Version 2 observations use the versioned `cooperative-node-content` policy: content, paths and modes of tracked, untracked and ignored files, Git HEAD and index, and the trusted configuration hash. Only the worktree root's Git administrative marker is excluded from the file tree; the marker and relevant HEAD/index are separately observed. Symlinks, special files, hard-linked files, unsupported Git layouts (including packed or symbolic managed branch refs), unstable reads, more than 10,000 entries, more than 100 MiB read, or a five-second deadline make the observation unavailable. Trusted-configuration read failures are recorded and reported with a bounded diagnostic, separately from the historical check outcome. Reads of administrative state count toward the bounds. Observations are not atomic and cannot detect every edit and revert. They are intended for cooperative local development, not a security boundary: ordinary Node pathname checks cannot prevent an unmanaged hostile intermediate-directory substitution or every outside read. Managed claims do not stop unmanaged processes or escaped descendants; a match is not a promise that state remains unchanged and never authorizes integration or cleanup.

Repositories with local configuration includes, checkout filters, fsmonitor, sparse checkout, or assume-unchanged/skip-worktree index flags are refused during new allocation. Git fsmonitor and hooks are disabled during allocation; no such configuration is modified.

## Prospective promotion and rollback

These are operator guardrails, not permission to deploy. Obtain separate explicit authorization before promotion, switching installations, restarting sessions or rollback. First quiesce the exact affected installations and managed work; reconcile uncertain ownership and retain work, records and evidence. Preserve an immutable accepted commit and the previous runnable installation with its dependencies and evidence. In a disposable environment, smoke-test the intended candidate, then only with approval switch the operator-selected installation and restart affected sessions. Existing sessions do not automatically acquire the new code.

If rollback is authorized, switch back to the preserved runnable installation and restart as approved; verify the selected installation rather than assuming a switch succeeded. Installation rollback does not roll back worktrees or changes, settle processes, clear claims or authorize replay of uncertain work. If persisted schema or version compatibility is uncertain or unsupported, stop and inspect; fail closed rather than adopting or deleting retained work.
