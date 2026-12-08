# pi-interactive-subagents

An independently maintained fork for asynchronous subagent orchestration in [Pi](https://github.com/badlogic/pi-mono): native messaging, retained workspaces, explicit verification and supervised lifecycle controls in **Rex and tmux**.

Built on [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents), this fork retains the baseline experience: delegate tasks to agents in separate terminal panes, keep working, and receive results automatically. Markdown role definitions, scoped tool access and the status widget remain central. Its development now extends beyond terminal support into coordinating implementation, review and verification without conflating completion with correctness. See [Acknowledgements](#acknowledgements) for the project's origins.

## What this fork adds

| Area | Capabilities |
| --- | --- |
| [Managed coding workflow](#optional-managed-workspace-workflow) | Opt-in parent guidance for normal-language requests; read-only discovery of prerequisites, compatible roles and checks |
| [Retained workspaces](docs/workspaces.md) | Named Git worktrees, same-workspace revisions, restricted read-only review and cooperative writer/reviewer ownership |
| [Checks and freshness](docs/workspaces.md#explicit-host-checks) | Trusted configured host checks; historical outcomes kept separate from advisory current freshness |
| [Native communication](#delegate-message-and-answer-questions) | Runtime-observed guidance, correlated questions and replies, and finished-session resume with retained permissions |
| [Durable results](#results-and-optional-structured-output) | Per-attempt saved handoffs and optional bounded JSON Schema validation |
| [Lifecycle supervision](#limits-and-lifecycle-controls) | Delegation budgets, cached status, active-turn abort, checkpoint/drain and cooperative subtree stop |
| [Terminal visibility](docs/compatibility.md#widget-and-compaction-configuration) | Rex integration alongside tmux, activity/uncertainty display and advisory compaction-watch escalation |

These features have different host and runner requirements. Basic pane delegation supports Rex or tmux; the retained edit/review/check workflow has been exercised with **native Pi 1.7/Rex**, and managed reuse/resume requires Rex numeric exit evidence. See [compatibility](docs/compatibility.md) before assuming equivalent support elsewhere. Tool restrictions and managed ownership are **not OS isolation**; model guidance is not an enforced scheduler.

## Quick start

Requires Pi and either [tmux](https://github.com/tmux/tmux) or [Rex](https://www.superlogical.com/rex). Load the package through your Pi package configuration, or load a source checkout explicitly:

```bash
# Inside tmux or a Rex terminal; replace the checkout path.
pi -e /path/to/pi-interactive-subagents/pi-extension/subagents/index.ts
```

Ask Pi to delegate, or use `/subagent scout Analyze the auth module`. The equivalent tool call is:

```typescript
subagent({ agent: "scout", name: "auth-review", task: "Analyze the auth module" });
```

Spawns return immediately. Children run in separate panes; results arrive as notifications that trigger a parent turn. No polling is needed. The widget distinguishes active watchers from retained uncertain attempts. Rex one-phase watchers stop active polling after a 60-second continuous observation-loss grace, retaining uncertain ownership rather than assuming a missing pane exited successfully. An agent configured to stay open does not send a final completion merely because one turn ended. To hide uncertain rows, use `/subagents dismiss <name>` or `/subagents dismiss --all`; `/subagents show dismissed` restores them. Dismissing the last visible row removes the widget, not retained ownership. See [display-only dismissal](docs/lifecycle.md#dismiss-uncertain-widget-rows).

### Compatibility and defaults

- **Ordinary delegation remains the default.** Existing roles are reusable; no per-task definition or mandatory output envelope is required. Managed workspaces need compatible restricted roles.
- Running Pi children require native messaging, with runtime receipts rather than simulated terminal input.
- Answer native questions using the **exact `questionId`** from the notification; it automatically selects native reply delivery.
- Parent workflow guidance, structured output and delegation limits are opt-in. Status and stop controls do not silently expand old retained resume permissions.

## Optional managed workspace workflow

Enable this when you want Pi to prefer a retained implementation → review → check workflow from an ordinary request, rather than having to spell out tool calls. This is persistent **parent guidance**, not an automatic fixer or a guarantee that every model follows the sequence.

### One-time project setup

Use a clean, supported Git repository and a persistent native Pi parent in **Rex**, trusted at that repository's root. In the source root:

1. Create `.pi/subagent-workflow.json`:

   ```json
   {"version":1,"enabled":true}
   ```

2. Configure `.pi/subagent-checks.json` with checks appropriate to your project. For example, adapt this Node test command to your repository:

   ```json
   {"version":1,"checks":{"unit":{"command":["node","--test","test/test.ts"],"cwd":".","timeoutMs":300000}}}
   ```

   Commands are trusted executable **argv**, not arbitrary shell strings supplied by a child. Dependencies and ignored local configuration are not copied into new worktrees.

3. Commit these files, or otherwise keep them out of nonignored untracked changes, so the source is clean before creating a workspace. Start the parent at that same root and approve project trust. The installed host must expose the project-trust API.

The bundled non-spawning `implementer` and read-only `reviewer` provide compatible starting roles. Project/global overrides can change eligibility; the parent uses `subagent_workspace_info` to discover the **resolved** roles, checks and actionable blockers without allocating a workspace or running checks. Resolve blockers rather than falling back to edits in the source checkout.

### Ask normally, then revise the retained work

> Implement this change using a subagent, review it and verify it. Don't integrate it.

The guidance directs the parent to create a named retained worktree, await implementation completion, obtain scoped diff/status context, await a read-only review of that same worktree, then run a configured check and inspect freshness. Each dependent step waits for the relevant automatic completion—no polling or treating a launch acknowledgement as a result.

For a later revision, ask in the same conversation:

> Revise that change using a subagent, review and verify it again, and tell me whether the earlier verification still applies. Don't integrate it.

The parent should retain the same named workspace, resume the original child or use compatible write reuse, and inspect the **old check after review completes**, while the worktree is quiescent, before running and inspecting a new check. Old evidence can become stale; `observed-match` means observations agree, **not that the command passed**.

Child completion, review findings, check outcome, advisory freshness and integration are separate facts. Reported blockers or uncertainty are not permission to replace work, widen tools or clear ownership. Nothing automatically merges, retries uncertain work or cleans up retained artifacts.

Set `enabled` to `false` or remove the workflow file to disable parent guidance. Explicit workspace calls remain available independently of that guidance: launch with `workspace: { mode: "new", name: "feature" }` and a compatible restricted native role, then resume or reuse the retained workspace after confirmed completion. Ordinary calls without `workspace` retain their existing behavior.

See [managed workspaces and host checks](docs/workspaces.md) for exact calls, configuration, supported Git layouts, ownership, recovery and advisory observation limits.

## Define an agent

Place Markdown definitions in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority is **project > global > bundled**.

```markdown
---
name: focused-editor
description: Implements focused changes
tools: read, write, edit, bash
auto-exit: true
system-prompt: append
---

Implement the assigned task. Report changes, checks and limitations.
```

Use the same definition for different tasks. Spawns must name a known role at every depth; child agents may spawn only roles in their `subagent_agents` list.

| Frontmatter | Meaning |
| --- | --- |
| `name`, `description` | Role identity and description shown by `subagents_list` |
| `model`, `thinking` | Optional defaults; thinking: `minimal`, `low`, `medium`, `high` |
| `tools` | Comma-separated tool allowlist; extension-backed tools require their providers |
| `subagent_agents` | Comma-separated roles this agent may spawn; grants delegation, message, stop, list and status tools |
| `skills` | Comma-separated skills to load |
| `session-mode` | `standalone` (default), `lineage-only` (parent link, no copied turns), or `fork` (copied caller context) |
| `system-prompt` | `append` or `replace`; if omitted, the body is prepended to the task |
| `auto-exit` | `true`: shut down after normal completion; omitted/`false`: stay open between turns |
| `interactive` | Controls stall/recovery notifications; defaults to the inverse of `auto-exit` |
| `cwd` | Default working directory; may select role-specific project context and configuration |
| `disable-model-invocation` | Hide from `subagents_list`; still spawnable by explicit name |
| `cli` | `claude` selects the Claude Code CLI instead of native Pi |

**Finishing a turn is not closing a session.** Use `auto-exit: true` for autonomous workers. Unanswered questions or running child agents suppress auto-exit; an escaped/aborted turn also leaves the session open. With `false`, asking an agent to “return” does not close its pane.

### Bundled roles

| Agent | Tools / purpose |
| --- | --- |
| `scout` | `read`, `grep`, `find`, `ls` — read-only reconnaissance |
| `researcher` | `web_search`, `web_fetch`, `safe_bash` — sourced research |
| `worker` | `read`, `write`, `edit`, `bash`; may spawn `scout` and `researcher` |
| `implementer` | `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls` — non-spawning implementation role for managed work |
| `reviewer` | `read`, `grep`, `find`, `ls` — non-spawning read-only review of retained work |

The general `worker` retains nested delegation and is not compatible with managed workspace launches as bundled; use `implementer` or another resolved compatible role. Restricted reviewers receive question transport but no shell or writing tools, so they must disclose evidence they cannot independently obtain.

Bundled roles use `auto-exit: true` and `system-prompt: append`, without pinning model or thinking. `safe_bash` is bundled; web tools require compatible external providers. See [tool access and compatibility](docs/compatibility.md#tool-access-and-extension-contracts).

## Delegate, message and answer questions

| Tool | Purpose |
| --- | --- |
| `subagent` | Launch a child asynchronously |
| `subagent_message` | Guide an open child or resume a finished native Pi session |
| `subagents_list` | Discover role definitions |
| `subagent_status` | Inspect the current parent's cached child records |
| `subagent_stop` | Request abort, checkpoint/drain or cooperative subtree stop; inspect request status |
| `subagent_workspace_info` | Parent-only, read-only discovery of trusted opt-in, managed prerequisites, resolved roles and configured checks |
| `subagent_check` | Run a trusted configured host check in a retained managed workspace |
| `subagent_check_status` | Inspect a check's historical outcome and advisory freshness |
| `ask_question` | Child-only: ask the orchestrator and wait for a reply |

### Launch

```typescript
subagent({ agent: "worker", name: "fix-login", task: "Fix login validation and run relevant tests" });
```

`agent` and `task` are required. Optional inputs are `name`, `model`, `cwd`, `outputSchema` and `workspace`. Names are unique within the parent session; duplicates are auto-suffixed. A launch's `cwd` overrides the role default, for example `cwd: "agents/sre"`.

### Guide an open child

```typescript
subagent_message({ name: "fix-login", delivery: "native", message: "Also cover empty passwords." });
```

Running Pi children require native delivery, preserving newlines. Omit `delivery` or specify `"native"`; terminal delivery to a Pi child is rejected, even when no question is pending. `runtime-observed` means the child runtime observed the message—not model understanding or transcript persistence. **Explicit native delivery never resumes a child or falls back to terminal typing.** An uncertain receipt is not permission to retry blindly.

External CLI children use terminal delivery by default. For those children, explicit `delivery: "terminal"` selects unconfirmed terminal typing; it is not a correlated question reply.

### Answer a question

Use the notification's exact ID:

```typescript
subagent_message({
  name: "fix-login",
  questionId: "<question ID from notification>",
  message: "Use the existing validation library."
});
```

`questionId` automatically selects native reply delivery; explicit `delivery: "native"` remains supported. Combining an ID with terminal delivery is rejected. A reply cannot resume a finished child or target an external CLI.

Ordinary guidance does not answer a question and is refused while a native question is pending. The refusal supplies the validated ID and a corrected invocation, without automatically converting guidance into an answer. Each child may have one pending question; separate children may ask in parallel.

### Follow up after completion

```typescript
// Omit delivery to allow resume of a finished, registered native Pi child.
subagent_message({ name: "fix-login", message: "Now add the missing regression test." });
```

Resume preserves the original resolved permissions, model and output contract, rather than applying later profile edits. See [messaging, questions and resume](docs/lifecycle.md#messaging-questions-and-resume) for boundaries and legacy behaviour.

## Results and optional structured output

Completed attempts save private result records before attempting parent notification. Notifications contain a bounded summary and saved result/session references. No output envelope needs to be defined by the agent author.

For machine-checked output, supply `outputSchema` as **JSON text on the launch call**, not in frontmatter:

```typescript
subagent({
  agent: "scout",
  task: "Count the matching files and return the count.",
  outputSchema: JSON.stringify({
    type: "object",
    properties: { count: { type: "integer" } },
    required: ["count"],
    additionalProperties: false
  })
});
```

The native Pi child is instructed to finish with one JSON value, without Markdown. Validation reports `valid`, `invalid`, `unavailable` or `cancelled`; unsupported schemas are rejected before dispatch, not silently downgraded. Without a schema, free-form text remains supported.

**Delivery receipt ≠ schema validity ≠ task success.** Neither a response nor matching JSON proves tests passed or workspace changes are correct. See [results and validation reference](docs/results.md).

## Limits and lifecycle controls

Optionally create `.pi/subagent-limits.json` in the root working directory **before the first delegation**:

```json
{"version":1,"maxActive":3,"maxDepth":2,"maxTotalLaunches":12}
```

This pins a tree-wide budget. Resumes count as launches; the root is depth `0`, direct children depth `1`. These are managed-delegation limits, not an OS sandbox.

| Control | Example / meaning |
| --- | --- |
| Status | `subagent_status({ name: "fix-login" })` — cached state, not OS liveness |
| Abort | `subagent_stop({ name: "fix-login", action: "abort-request" })` — interrupt an **active turn**, not close an idle session |
| Checkpoint/drain | `subagent_stop({ name: "fix-login", action: "checkpoint-drain", scope: "tree" })` — request a handoff and fence new tree admissions |
| Subtree stop | `subagent_stop({ name: "fix-login", action: "subtree-stop-request", scope: "tree" })` — cooperatively stop the target and its managed descendants |

Checkpoint/drain and subtree stop require a managed native Pi tree. **Both fence new spawn/resume admissions across the entire tree, including siblings. The fence persists; there is no automatic unlock.** Existing siblings are not subtree-stop targets. These controls do not provide rollback or guarantee arbitrary processes stopped.

Use the returned request ID with `checkpoint-status` or `subtree-stop-status` to inspect progress. See [lifecycle and recovery reference](docs/lifecycle.md) before using tree controls.

## Configuration and further documentation

Rex is selected when `$REX_BLOCK` is set, otherwise tmux when `$TMUX` is set; Rex wins if both are present. `PI_SUBAGENT_MUX=rex` or `tmux` overrides selection.

The widget and compaction watch use package-root `config.json` (copy `config.json.example`). Tool display toggles with `Ctrl+Alt+O`; completion messages expand with `Ctrl+O`.

- [Managed workspaces](docs/workspaces.md): project opt-in, workflow discovery, retained worktrees, trusted host checks, freshness and recovery.
- [Results](docs/results.md): saved records, schema restrictions, validation limits and evidence meanings.
- [Lifecycle](docs/lifecycle.md): messages, questions, resume, budgets, status, stop semantics and uncertainty.
- [Compatibility](docs/compatibility.md): hosts, backends, configuration, tool access and troubleshooting.
- [Integration testing](test/integration/README.md): experimental test foundations and live-execution gates; not a ready-to-run backend acceptance suite.

## Acknowledgements

This independently maintained fork builds on [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents), the tmux-focused fork that provided its starting point. Subsequent work here includes Rex integration, compaction-watch guidance, native communication and lifecycle supervision, durable results, and the retained workspace/review/check workflow described above. This is a description of this fork's development, not an exhaustive comparison with every current upstream version.

The project originated with [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which introduced the subagent architecture, multi-multiplexer surface layer and status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/). That history includes cmux, zellij and WezTerm support; this fork's documented terminal backends are **Rex and tmux**, not a promise of all ancestral integrations.

## License

MIT
