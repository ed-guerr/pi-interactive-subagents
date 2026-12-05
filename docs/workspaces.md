# Managed workspaces (experimental)

Use `workspace: { "mode": "new", "name": "feature" }` on a `subagent` request to create a separate Git worktree and branch at the selected repository's committed HEAD. Names are simple ASCII letters, digits, `_` or `-`, begin with a letter or digit, and are at most 64 characters. They are scoped to the Git common repository, not to the child display name. A repeated `new` name refuses; an unnamed `new` receives a generated, inspectable name. The selected cwd must be the repository root and clean, including nonignored untracked files, when creating a worktree.

After confirmed completion, `subagent_message` can resume the original managed child with its retained loadout and worktree. Alternatively a later `subagent` can use `workspace: { "mode": "reuse", "name": "feature" }` to work in that same worktree, including its dirty edits. The reuse cwd selects the original source repository root; the retained identity, original session binding, worktree and branch must still validate. A missing or altered identity refuses rather than creating a replacement. Legacy B1 work without a lifecycle record remains inspectable but cannot be automatically resumed or adopted.

For review, use `workspace: { "mode": "reuse", "name": "feature", "access": "review" }` with an explicitly restricted profile containing only built-in `read`, `grep`, `find`, `ls` and ordinary `ask_question` transport. Multiple managed reviews may share a quiescent workspace; a managed writer excludes all reviews and other writers. The default access is `write`. Managed children require native Pi, an explicitly restricted non-spawning tool profile and a new surface. Reuse and resume require the Rex numeric exit probe. Initial two-phase launches can still be made, but their ownership cannot be proven released and reuse remains fenced. Delegation limits and resume grants continue to apply; requests without `workspace` retain their normal behavior.

Claims are repository-scoped and coordinate participating managed processes only. A claim is released only for its matching attempt after a numeric exit probe confirms the managed pane program exited. Cancellation, a closed pane, a dead PID, a lost watcher, an uncertain backend dispatch, or a parent restart does not prove settlement. Claims and abandoned locks are never automatically stolen, aged out or deleted. Inspect the retained references and reconcile uncertainty manually; no automatic retry is attempted. Numeric parent exit does not prove descendant processes stopped. Managed coordination is not OS isolation and does not prevent external or unmanaged processes from modifying the worktree.

Launch status, completion and durable results identify the workspace name, access, path and branch. Completion is not verification or integration. Inspect the worktree and branch before deciding explicitly how to integrate. No merge, stash, setup hook, dependency installation, secret or ignored configuration copying, or automatic workspace cleanup occurs. New managed attempt results use envelope version 4 with a versioned workspace identity and `integrated: false`; B1 version 3 remains readable, and versions 1 and 2 remain the ordinary and structured-only formats.

## Explicit host checks

A parent in a trusted Pi project session rooted at the original repository can call `subagent_check({ "workspace": "feature", "check": "unit" })`. Optional `cwd` may select only that same canonical session root; open and trust a parent at another root before checking its workspaces. Pi versions without the project-trust API are refused. Children cannot run this tool.

The original source root (not the retained worktree) supplies `.pi/subagent-checks.json`:

```json
{"version":1,"checks":{"unit":{"command":["node","--test","test/test.ts"],"cwd":".","timeoutMs":60000}}}
```

Names are simple identifiers. Commands are direct argv, not shell strings; cwd is a relative directory inside the worktree, without traversal or symlinks; timeout is 1–300000 ms. The configuration is trusted executable host code, not a sandbox. Only PATH, LANG, LC_ALL, TERM and TMPDIR are inherited when present; HOME, secrets and other environment variables are not passed. No setup or dependencies are copied. Check records and capped output logs are private local artifacts but can contain sensitive command output; inspect and handle them accordingly.

A check holds an exclusive managed write claim and conflicts with managed writers, reviews and checks. It records a historical outcome independently of agent completion and integration; it does not establish current freshness. Interrupted or uncertain ownership is retained for inspection, never automatically retried or cleared. Process-group cleanup is bounded and cannot guarantee settlement of descendants that escape the group. There is no automatic fixer, merge or workspace cleanup.

Repositories with local configuration includes, checkout filters, fsmonitor, sparse checkout, or assume-unchanged/skip-worktree index flags are refused during new allocation. Git fsmonitor and hooks are disabled during allocation; no such configuration is modified.
