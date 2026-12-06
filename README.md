# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono), running in tmux or Rex panes. Delegate a task, keep working, and receive its result automatically.

**tmux + Rex fork of [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents).** See [Acknowledgements](#acknowledgements).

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

Spawns return immediately. Children run in separate panes; results arrive as notifications that trigger a parent turn. No polling is needed. The widget distinguishes active watchers from retained uncertain attempts. An agent configured to stay open does not send a final completion merely because one turn ended.

### Upgrading from the previous version

- **Existing agent definitions remain compatible.** Roles are reusable; no per-task definition or new mandatory input/output format is required.
- Running native Pi messages now default to native delivery, with runtime receipts rather than simulated terminal input.
- Answer native questions using **explicit native delivery and the exact `questionId`** from the notification.
- Structured output and delegation limits are optional. New status and stop controls do not silently expand old retained resume permissions.

## Define an agent

Place Markdown definitions in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority is **project > global > bundled**.

```markdown
---
name: implementer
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

Bundled roles use `auto-exit: true` and `system-prompt: append`, without pinning model or thinking. `safe_bash` is bundled; web tools require compatible external providers. See [tool access and compatibility](docs/compatibility.md#tool-access-and-extension-contracts).

## Delegate, message and answer questions

| Tool | Purpose |
| --- | --- |
| `subagent` | Launch a child asynchronously |
| `subagent_message` | Guide an open child or resume a finished native Pi session |
| `subagents_list` | Discover role definitions |
| `subagent_status` | Inspect the current parent's cached child records |
| `subagent_stop` | Request abort, checkpoint/drain or cooperative subtree stop; inspect request status |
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

Running native Pi children use native delivery by default, preserving newlines. `runtime-observed` means the child runtime observed the message—not model understanding or transcript persistence. **Explicit native delivery never resumes a child or falls back to terminal typing.** An uncertain receipt is not permission to retry blindly.

External CLI children use terminal delivery by default. Explicit `delivery: "terminal"` selects unconfirmed terminal typing; it is not a correlated question reply.

### Answer a question

Use the notification's exact ID:

```typescript
subagent_message({
  name: "fix-login",
  delivery: "native",
  questionId: "<question ID from notification>",
  message: "Use the existing validation library."
});
```

Ordinary guidance does not answer a question and is refused while a native question is pending. Each child may have one pending question; separate children may ask in parallel.

### Follow up after completion

```typescript
// Omit delivery to allow resume of a finished, registered native Pi child.
subagent_message({ name: "fix-login", message: "Now add the missing regression test." });
```

Resume preserves the original resolved permissions, model and output contract, rather than applying later profile edits. See [messaging, questions and resume](docs/lifecycle.md#messaging-questions-and-resume) for boundaries and legacy behaviour.

## Optional managed workspace workflow

Ordinary delegation remains the default. To retain edits separately, delegate from a clean repository root with `workspace: { mode: "new", name: "feature" }` and a restricted, non-spawning native Pi role. After confirmed completion, resume that child or reuse the named workspace for a restricted review. A trusted parent can run a preconfigured host check and inspect its historical outcome and advisory freshness; then inspect the retained branch and diff and explicitly decide whether to integrate. Completion, a passing check and integration are separate decisions; none triggers an automatic merge.

See [managed workspaces and host checks](docs/workspaces.md) for the exact calls, trust, ownership, recovery and compatibility boundaries.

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

- [Managed workspaces](docs/workspaces.md): retained worktrees, trusted host checks, freshness and recovery.
- [Results](docs/results.md): saved records, schema restrictions, validation limits and evidence meanings.
- [Lifecycle](docs/lifecycle.md): messages, questions, resume, budgets, status, stop semantics and uncertainty.
- [Compatibility](docs/compatibility.md): hosts, backends, configuration, tool access and troubleshooting.
- [Integration testing](test/integration/README.md): developer verification procedures and constraints.

## Acknowledgements

This repository is forked from [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents), the tmux-focused fork on which these Rex and compaction-watch additions are based.

The project originated with [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which introduced the subagent architecture, the multi-multiplexer surface layer (including cmux, zellij, and WezTerm), and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/).

## License

MIT
