# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono), running in tmux or Rex panes. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

**tmux + Rex fork of [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents).** See [Acknowledgements](#acknowledgements) for the project's origins.

## How it works

`subagent()` returns immediately. The sub-agent runs in its own pane — a right split off the parent pi pane (a tmux pane, or a named Rex block in the parent's session), so pane creation never steals keyboard focus. A widget above the input distinguishes active watchers from retained uncertain attempts, and when a result is available it is steered into the main session as a notification that triggers a new turn.

```
╭─ Subagents ───────────────── 2 active · 0 uncertain ─╮
│ 00:23  scout      active · bash 7m                 │
│ 00:45  scout-2    waiting 2m                       │
╰────────────────────────────────────────────────────╯
```

Spawn several in parallel — they run concurrently and steer results back independently as each finishes.

### Result handoffs

Initial and resumed attempts publish private, versioned records under `<child-session>.results/` before attempting a parent notification. Each attempt retains its own envelope and, when available, an output file. The notification contains a bounded summary and the result and session references, not the full output in its details. Summaries are at most 8 KiB UTF-8, envelopes at most 64 KiB, and output copies at most 16 MiB. For larger output the record identifies overflow rather than presenting a truncated copy as complete; inspect the original session reference. CLI captures may be incomplete and are not equivalent to a full native transcript. Records are not automatically deleted.

A response being available does not verify the task or prove a process/descendants stopped. Missing output is unknown, provider/runtime failure is failed, and watcher cancellation records cancellation rather than proof of termination. Reported exit codes are not OS-exit evidence; workspace and check verification are unavailable unless separately established. Resume output is restricted to the new attempt.

If a watcher fails or is cancelled, the current runtime retains the attempt as `retained-uncertain` instead of closing its surface or treating it as finished. The widget labels it uncertain without presenting cached activity as current; status reports unknown process state; control and resume are refused until the situation is manually inspected and reconciled. There is no automatic recovery or unlock here. The in-process guard is not a durable cross-parent lease; restarting or reloading does not prove the child exited. Ordinary legacy completion still uses its existing weaker evidence, and managed descendant stop remains separate work.

A durable notification intent records an **attempt**, not delivery or model acceptance. A crash or send error can leave delivery uncertain; duplicate callbacks do not automatically resend. Persistence failures and partial/conflicting records are retained for inspection rather than overwritten or repaired automatically. There is no result-retrieval tool or replay scheduler. Optional structured-output schema validation is described below.

The public structured-output consumer's Draft7 validator rejects prototype-named schema keywords and `__proto__` keys in schema maps named `properties`, `patternProperties`, `dependencies`, `definitions`, or `$defs`. Referenced literal data is screened when used as a schema; ordinary literal data is not. Local pointers, named anchors and nested `$id` scopes are supported when resolved by the installed validator; unresolved references are rejected without fetching. A `$ref` with validation-keyword siblings is rejected because the backend does not reliably implement Draft7's ignored-sibling behavior.

The validator rejects `multipleOf`, and the `int64` and `float` formats: the current backend can respectively misclassify floating-point multiples, accepts out-of-range integers, or does not enforce the format. JSON numbers that do not survive an exact decimal round-trip through JavaScript, or whose tokens exceed 4096 characters, are unsupported; an unsupported output number is reported as unavailable rather than invalid. The worker uses a version- and shape-guarded adapter for Ajv 8.18.0's JSON equality function. Its optimized string `uniqueItems` path can miss duplicate `"__proto__"` strings: when such a schema is present and the output contains such a duplicate array anywhere, evaluation is unavailable, even if that array is unrelated to that schema location. Other strings and prototype-named object fields remain supported. These restrictions prevent false validation results.

`subagent_status({name?})` provides on-demand, bounded inspection of cached records owned by the current parent session. Records identify shortened display fields in `truncatedFields`. A missing record means not tracked, not that a child finished or stopped. Cached activity and backend hints do not verify process identity or liveness and do not authorize termination. Results arrive automatically; polling is not required. Terminal steering is unconfirmed injection, not a native inbox or delivery guarantee; native inbox and stop controls are not implemented. Native Pi resume after exit requires a retained loadout; Claude and unknown runners are unsupported for resume. Newly fanout-authorized coordinators receive this tool; older retained resume allowlists are not expanded.

### Optional delegation-tree limits

An operator may place `.pi/subagent-limits.json` in the root session's working directory before the first delegation, for example:

```json
{"version":1,"maxActive":3,"maxDepth":2,"maxTotalLaunches":12}
```

All fields are required. Limits are integers from 0 through 4096; zero denies the corresponding admission. The root has depth 0, and direct children have depth 1. Active counts managed attempts, including reservations, not OS processes. Initial launches and resumes consume the cumulative launch budget; a resume preserves the child's depth and sandbox. Independent root sessions have independent budgets. Policy is pinned to a root session, not reloaded when the file changes or is removed. An initially unconfigured root remains unconfigured. Legacy unconfigured descendants are not adopted into a newly configured tree.

Private versioned state and an anchor are retained alongside the root session; managed children retain their exact loadout and inherited grant alongside their session. Do not delete or edit these files while the tree may be used. Interrupted launches, failed dispatches, watcher cancellation, missing state, and abandoned locks can leave admission blocked or uncertain; inspect retained artifacts before any manual recovery. The implementation does not automatically reclaim uncertain slots, clean stale locks, or restart work. Only a numeric one-phase pane-program exit probe releases its own slot; screen sentinels, sidecars, two-phase shell completions, and watcher failures retain uncertain slots. This is not proof that descendant OS processes stopped. These are cooperative managed-delegation limits, **not an OS sandbox**; arbitrary shell processes are not controlled. Managed external CLI runners and pre-created surfaces are rejected rather than treated as equivalent to native Pi delegation. State is bounded to 4096 launch attempts and 2 MiB per state file, whichever is reached first.

### Terminal backends

Subagents run in the multiplexer pi itself is running in:

- **Rex** — when pi runs in a Rex terminal (`$REX_BLOCK` set), subagents open as *named* Rex blocks in the parent's session, visible in the Rex app.
- **tmux** — when pi runs inside tmux (`$TMUX` set).

When both are present (e.g. tmux nested inside a Rex pane), **Rex wins**: subagent panes land where the Rex app and the agent's capture tools can see them. Force a specific backend with:

```bash
export PI_SUBAGENT_MUX=rex   # or: tmux
```

If your shell startup is slow and launch commands get dropped before the prompt is ready, raise the delay:

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500   # default: 500
```

### Subagent identity env (contract)

Every subagent pi process is launched with an env prefix built by
`buildSubagentEnvParts()` (single source of truth for launch and resume — the
two cannot drift). These vars are a **contract** with extensions loaded into
the subagent; keep the names and invariants stable:

- `PI_SUBAGENT=1` — **always set**, including agentless (fork) spawns. Marks
  this pi process as a subagent. The `ask-user-questions` extension keys off
  this to skip registering `ask_user_question`: subagents escalate via
  `ask_question` (subagent-done.ts → orchestrator → top-level session) and
  must not open human-facing dialogs directly (which would also report
  `blocked:question` — a tab badge/notification — on the subagent tab).
- `PI_SUBAGENT_AGENT=<profile>` — agent profile name; **not set** for agentless
  spawns. Consumers must tolerate absence (subagent-done.ts uses `?? ""`).
- `PI_SUBAGENT_ALLOWED=<names>` — nested-spawn allowlist (only when granted).
- `PI_SUBAGENT_STATUS_ALLOWED=0|1` — explicit status registration capability, derived from the captured tool allowlist; null or old allowlists deny it. Child launches clear inherited grants.
- `PI_CODING_AGENT_DIR=<dir>` — config dir propagation (a target-local
  `.pi/agent/` wins over the parent's).
- Bookkeeping: `PI_SUBAGENT_NAME` / `SESSION` / `ID` / `ACTIVITY_FILE` /
  `AUTO_EXIT` / `SURFACE` (launch only).

### How panes are launched

The two backends use different spawn strategies:

- **tmux (two-phase):** split a shell pane, wait for the shell to be ready, then type the launch command in. The shell stays alive after the agent exits, so completion is detected from the `__SUBAGENT_DONE_<code>__` sentinel printed on screen.
- **rex (one-phase):** the launch script *is* the pane's own program (`rex split --keep-open -- bash <script>`). There is no shell to wait for — the agent starts immediately — and when the agent exits the script exits with the agent's exit code, which the extension reads from the pane's `process.last_exit` (the **exit probe**). The on-screen sentinel is still printed as a fallback. One-phase resume works the same way for `subagent_message`.

### Pane sizing

Repeated right-splits halve the anchor's space, so panes drift to uneven widths. Both backends re-balance after every spawn and exit (debounced):

- **rex** — the parent window's tiled layer is equalized through Rex's layout API (`session.view` + `session.resize_pane`). Only pure horizontal chains are touched; vertical or mixed user-arranged layouts are left alone.
- **tmux** — the extension re-applies a named layout, defaulting to `even-horizontal`. Change it via the `SUBAGENT_TMUX_LAYOUT` constant in `pi-extension/subagents/tmux.ts` (any tmux layout: `main-vertical`, `tiled`, …).

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent in a dedicated pane (tmux or Rex, async) |
| `subagent_message` | Message a sub-agent by name — steers it if running, resumes its session if finished |
| `subagent_stop` | Native abort request, checkpoint drain/status, or cooperative subtree stop/status |
| `subagents_list` | List available agent definitions |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question and wait for the reply |

There is also a `/subagent <agent> <task>` command for spawning directly.

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Must be unique — duplicates are auto-suffixed (`scout`, `scout-2`, …) |
| `model` | string | agent's model | Override the model for this spawn |
| `cwd` | string | agent's `cwd` | Working directory (see [Role folders](#role-folders)) |
| `outputSchema` | string | omitted | JSON text containing a supported JSON Schema draft-07 schema; native Pi children only |

### Structured output

Pass the schema as **JSON text**, not an object. For example:

```typescript
subagent({ agent: "scout", task: "Report the count", outputSchema: '{"type":"object","properties":{"count":{"type":"integer"}},"required":["count"],"additionalProperties":false}' });
```

The schema is prepared before dispatch. Invalid, unsupported, or unavailable schemas fail closed; there is no fallback to an unstructured run. Schemas are limited to 32 KiB and a bounded, supported subset of draft-07 (including only supported keywords, formats and references). The child is instructed to finish with one JSON value, without Markdown or extra text. This is guidance, not a guarantee that the model will comply.

Each completed attempt is checked against the retained schema using that attempt's final assistant text. The completion notification references a durable result record whose `verification` includes a schema digest and `status`: `valid`, `invalid`, `unavailable`, or `cancelled`, with a reason when not valid. Invalid JSON or a mismatch is not silently repaired; missing evidence, validation limits, and infrastructure failures are not success. Schema validation establishes only that the response matched the schema—not that the task, workspace, or checks succeeded. The response is limited to 16 MiB for validation.

A finished child's `subagent_message` resume keeps its original schema and sandbox, even if the agent definition changes; each resumed attempt is validated separately. A nested child's schema is independent and must be requested explicitly. Missing, unsafe, or mismatched retained contract data prevents resume instead of downgrading it. The registry, loadout, and private contract artifacts are local coordination records, not OS isolation; preserve them for inspection after uncertain failures. Coordination is scoped to the current extension instance and does not establish durable exclusive ownership across restarts or multiple parent processes.

### Cooperative checkpoint and managed-tree drain

`subagent_stop({ name: "scout", action: "checkpoint-drain", scope: "tree" })` fences **all new managed spawn and resume admissions in the same delegation tree**, including siblings, then asks the named currently owned managed native Pi child for a best-effort checkpoint. `scope: "tree"` is required; unmanaged and external CLI children are unsupported. No workspace tools or permissions are added. The child may provide a bounded final-response report, which is an agent assertion, not a verified workspace artifact or proof of task success.

Use `subagent_stop({ action: "checkpoint-status", requestId: "..." })` to inspect the persisted fence, request, runtime receipt, first report, report-conflict state and managed active count separately. `reportConflict` is `"confirmed"` when a conflict record exists and `"unknown"` otherwise; missing evidence does not prove that no conflict occurred, including after restart. Do not treat it as a boolean. Drained means **zero active managed child attempts**, not that the root parent, workspace, unmanaged descendants or operating-system processes are settled. A runtime receipt means only observed delivery, not understanding or completion; numeric process exit is not established by this status. Uncertain and already-admitted work remains counted until existing lifecycle evidence permits release.

The fence persists even after drain, cancellation, timeout, delivery failure or restart; there is no automatic unlock or replay. Inspect retained private records and reconcile manually after uncertainty. A pending correlated question is not answered by checkpoint guidance. This is coordination, not OS isolation, cancellation, rollback or a guarantee that writes stopped. Live backend behavior is not established by fixture tests.

### Cooperative managed-subtree stop

`subagent_stop({ name: "scout", action: "subtree-stop-request", scope: "tree" })` requests a cooperative stop of the named currently owned, managed native Pi child and its managed descendants. Both `name` and `scope: "tree"` are required. Before delivery, it persists a fence against **all new managed spawn and resume admissions in the delegation tree**, including from the caller and siblings. The caller and siblings are not stop targets: existing sibling ordinary work and correlated replies remain available, although new attempts are fenced. Ordinary work addressed to a fenced descendant is rejected; a correlated reply to its pending question remains available. Work already admitted or queued in the SDK is not recalled.

Each participating owner coordinates its own managed children first. Once its fenced descendants have released their managed reservations and have numeric exit evidence, the participant requests its own checkpoint and, after a report and guarded idle checks, invokes the public SDK shutdown. This is cooperative: a report is an agent assertion and the SDK shutdown call is an invocation, not proof of process exit. A leaf can participate without the delegation-owner extension only when its authenticated tree record proves there are no managed descendants requiring coordination. A missing, ambiguous, stale or unsupported owner, unbound descendant, invalid grant, pending question, or unsupported child can leave the operation refused or uncertain; there is no terminal or external-CLI fallback. Existing child tools, extensions, output schema and retained loadouts are not widened to perform a stop.

Use `subagent_stop({ action: "subtree-stop-status", requestId: "..." })` with the exact request ID. Its details contain the persisted `fence` and `participants`; each participant identifies its reservation attempt, whether it is still active, its binding (or `null`), native delivery `evidence` (or `null`), and checkpoint evidence (or `null`). A binding separately records controller phase, checkpoint ID, shutdown phase and numeric exit evidence. Checkpoint evidence includes the first report and `reportConflict`: `"confirmed"` requires a valid conflict record; `"unknown"` does not assert that no conflict occurred. Receipt, report, shutdown invocation, managed lifecycle release and numeric exit are distinct evidence, not interchangeable success states. Neither stop action nor status establishes structured-result validity, task success, checks, workspace settlement, or exit of an OS process tree.

The fence remains after cancellation, timeout, partial delivery or persistence failure, and restart; inspect status and retained records before reconciliation. A missing inherited grant is not permission to treat retained managed identity as unmanaged, and an absent receipt does not prove that a controller mutation failed. There is no automatic replay, retry, unlock or fallback. Human input, unmanaged descendants and external processes are outside this coordination. It is not OS isolation, rollback, a durable exclusive lease across parent processes, or a guarantee that mutations have stopped. Fixture coverage is not live-backend acceptance.

### Cooperative abort request

`subagent_stop({ name: "scout", action: "abort-request" })` requests the public Pi SDK abort for a currently tracked native Pi child and active turn. Both fields are required. External CLI children, finished children, older receivers and unsupported actions are rejected without terminal fallback or resume. An `abort-invoked` receipt means only that the child's public SDK `abort()` returned normally; it does **not** establish tool completion, process or descendant exit, persistence, shutdown, task cancellation or rollback. Tools that ignore cancellation and blocked synchronous code may continue; partial mutations remain. Inspect retained records after uncertain publication or receipt failure; do not automatically retry.

This request requires a host whose public extension context exposes a live current-run `signal` accessor. The supported installed Earendil 1.7 implementation exposes that accessor; the repository's Mario 0.65 implementation snapshots the signal and is unsupported for abort requests. Such receivers omit the abort capability and the request is rejected before publication; ordinary native guidance and correlated replies remain available. The receiver binds the published turn nonce to the signal observed at publication and checks that the same non-aborted signal is current immediately before invoking abort. These compatibility statements are based on inspected SDK implementations and controlled fixtures, not live SDK integration testing.

The host may clear queued steering and follow-up messages and restore their text to the editor when abort is requested. No queue-preservation promise is made, and a previously observed message is not proof of later execution. A pending correlated question is not answered by an abort request.

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running native Pi** — by default, native delivery preserves newlines and waits for a runtime receipt. Explicit `delivery: "terminal"` instead types into the live pane (newlines flattened), with unconfirmed delivery.
- **Running external CLI** — omitted delivery uses terminal typing, with unconfirmed delivery.
- **Finished** — the session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, result steered back later. The resumed run reclaims its original name.

For a running native Pi child, by default (or with explicit `delivery: "native"`), `subagent_message({ name: "scout", message: "line one\nline two", delivery: "native" })` preserves newlines and waits up to two seconds for an exact `runtime-observed` receipt. This means the child extension saw the marked user message at its public lifecycle event, not that it was persisted in the transcript or understood by the model. A timeout or cancellation after publication is uncertain and does not revoke the message; do not automatically retry it. Native delivery never resumes a child or falls back to terminal typing, and fails for CLI, legacy, or finished children. Without a `questionId` it is guidance, not a question reply, and is refused while a question is pending. Messages must fit both the raw and encoded record limits; heavily escaped text may be rejected before publication. Explicit `delivery: "terminal"` selects the compatibility path; omitted delivery for a finished child retains resume behavior. Native records are private same-user coordination, not OS isolation; bounded retained records eventually require manual inspection rather than automatic deletion.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. A nested sub-agent that spawns children gets its own registry keyed by its own session id. Resume is refused with a clear error (listing known names) if the name isn't registered, the session file is gone, or the session predates sandboxed resume.

**Resume replays the original sandbox.** At spawn time the fully-resolved loadout — tool allowlist, backing extensions, model, thinking level, system prompt, spawn whitelist, cwd — is snapshotted to `<session>.loadout.json`. Resume rebuilds the exact same restricted process from that snapshot rather than relaunching unrestricted.

### ask_question

A managed native Pi sub-agent can ask its orchestrator one freeform question at a time. The session **stays open** (parked as `waiting`) instead of exiting; the parent notification includes a question ID and reply hint. Reply explicitly with `subagent_message({ name, message, delivery: "native", questionId })`, using the exact ID from that notification. Direct terminal text and ordinary guidance are not correlated answers. Questions from separate children can be pending in parallel.

The question is answered only when the child runtime observes the matching native reply, including if it arrives before the child parks. A receipt does not prove model understanding or action. A reply intent is exclusive: if delivery or its receipt is uncertain, inspect retained records rather than retrying automatically. A restarted receiver has a new incarnation; old questions remain historical and are not automatically resumed or resent. A managed child without its native receiver cannot ask a correlated question. Older children may use an explicitly identified legacy question path and its terminal reply behavior; native replies to receivers without the capability are rejected. If no answer arrives, the session remains open. Only available inside sub-agent sessions.

## Bundled agents

| Agent | Tools | Role |
| ----- | ----- | ---- |
| **scout** | `read`, `grep`, `find`, `ls` | Fast read-only codebase recon |
| **researcher** | `web_search`, `web_fetch`, `safe_bash` | Web research, synthesized into a sourced brief |
| **worker** | `read`, `write`, `edit`, `bash` + spawning | General implementer; may spawn `scout` and `researcher` |

Bundled profiles do not pin a model or thinking level; normal Pi defaults apply unless overridden by a custom profile or a spawn's `model` parameter. All three are autonomous (`auto-exit: true`) and carry their identity in the system prompt (`system-prompt: append`).

The researcher requires compatible providers for `web_search` and `web_fetch`; those tools are not standard Pi built-ins. `safe_bash` is bundled with this repository. The worker itself requires no external web tools, but delegating to the researcher requires those providers to be available in the child.

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority: **project > global > package-bundled** — a project-local file overrides a bundled agent with the same name.

```markdown
---
name: my-agent
description: Does something specific
model: openrouter/z-ai/glm-5.3
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | `minimal`, `low`, `medium`, or `high` |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `web_fetch`, `safe_bash`, `video_extract`, `youtube_search`, `google_image_search`. Only the extensions backing the listed tools are loaded into the child |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **Presence of this field grants the spawning toolset** (`subagent`, `subagent_message`, `subagent_stop`, `subagents_list`) and restricts spawn targets to the list. Omit it and the agent cannot spawn at all |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` — see below |
| `system-prompt` | string | `append` or `replace`: pass the body as the child's `--append-system-prompt` / `--system-prompt`. Omit and the body is prepended to the task prompt instead |
| `auto-exit` | boolean | Auto-shutdown when the agent finishes (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent (see below) |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `cli` | string | `claude` runs the agent via the Claude Code CLI instead of pi |

### session-mode

- `standalone` — fresh session, no lineage link to the caller (default)
- `lineage-only` — fresh session with `parentSession` linkage for discovery/fork UX, but no copied turns
- `fork` — child session seeded with the caller's conversation context

### auto-exit

With `auto-exit: true`, the session shuts down when the agent's turn ends — the agent just writes its final message and stops (there is no "done" tool). The last assistant message becomes the summary returned to the parent. Recommended for all autonomous agents.

Notes:

- **Manual input does not strand an auto-exit sub-agent.** If a human types into the pane, the session still closes once that turn completes normally — only an escape/abort leaves it open.
- **Auto-exit is suppressed while work is in flight:** the session parks as `waiting` instead of exiting when an `ask_question` is still unanswered, or when the agent's own child sub-agents are still running (a worker can stop after dispatching children and stays open until the last result returns).

### interactive

Controls whether `stalled`/`recovered` status transitions send a steer message to the parent session. Defaults to the inverse of `auto-exit`: autonomous agents get stall pings; user-driven agents stay quiet (the user is already working in that pane — the widget still updates). Set explicitly to override.

## Tool access control

Access is **whitelist-only**. Every sub-agent process is launched with `--no-extensions` (extension discovery disabled) and `--tools <allowlist>`; only the extensions backing the listed tools are loaded back in explicitly. There is no default toolset and no deny-list — an agent gets exactly what its frontmatter lists. The restriction survives resume via the loadout snapshot.

Spawns must name a known agent at **every** depth. A top-level session may spawn anything discoverable; a sub-agent may only spawn the agents in its `subagent_agents` list (enforced via `PI_SUBAGENT_ALLOWED`). There is no agentless spawn route, so a child can never escalate to a full-toolset profile by omitting its agent.

Extensions can register additional tools for sub-agents at runtime via `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (CLAUDE.md, skills, extensions) apply:

```
project/
└── agents/
    ├── game-designer/   ← CLAUDE.md, .pi/…
    └── sre/             ← CLAUDE.md, .pi/…
```

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

Set a per-agent default with `cwd:` in frontmatter.

## Status widget & configuration

The widget tracks each sub-agent from a runtime activity snapshot written by the child: `starting`, `active` (turn/provider/tool work), `waiting` (open for input or another stage), `stalled` (no valid snapshot for too long), or `running` (fallback). Sub-agent sessions also show their own tools widget — toggle it with `Ctrl+Alt+O`. Completion messages expand with `Ctrl+O`.

Status display and compaction watch are configured via `config.json` in the package root (copy `config.json.example`; it's gitignored):

```json
{
  "status": {
    "enabled": true
  },
  "compactionWatch": {
    "enabled": true,
    "warnAt": 6,
    "ceilingAt": 20
  }
}
```

### Compaction watch

Compaction watch helps catch agents repeatedly re-investigating the same hypotheses as context is compacted. It is enabled by default for non-interactive Pi subagents (`interactive: false`) and requires `status.enabled: true`. Interactive agents are left alone.

- **Recurring checkpoints:** at 6 compactions, then every additional 6 by default, the harness steers the child to update `.tmp/<name>/state.md` in its working directory with a hypothesis ledger, supporting evidence, and its exact next action. The first checkpoint tells a stuck agent to call `ask_question`; later checkpoints explicitly tell it to stop and ask if there is no new evidence since the previous checkpoint.
- **Ceiling escalation:** at 20 compactions by default, the harness sends a one-shot notification to the parent and instructs the child to stop iterating, finalize its state file, and call `ask_question`. The parent can redirect it or stop it and dispatch a fresh agent using that handoff. **The ceiling does not automatically kill the process** — the checkpoint and stop directives are instructions to the agent, not enforced execution limits.
- **A heuristic, not proof of a stall:** healthy work can compact frequently too. Checkpoints preserve state and encourage escalation rather than treating every compaction as a failure.

Set `compactionWatch.enabled` to `false` to disable these interventions without disabling status tracking. `warnAt` and `ceilingAt` must be positive integers, with `ceilingAt > warnAt`.

## Requirements

- [pi](https://github.com/badlogic/pi-mono)
- A terminal multiplexer: [tmux](https://github.com/tmux/tmux) **or** [Rex](https://www.superlogical.com/rex)

```bash
tmux new -A -s pi 'pi'      # tmux
# — or run pi in a Rex terminal (Rex app pane, or: `rex new` then `pi`)
```

## Acknowledgements

This repository is forked from [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents), the tmux-focused fork on which these Rex and compaction-watch additions are based.

The project originated with [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which introduced the subagent architecture, the multi-multiplexer surface layer (including cmux, zellij, and WezTerm), and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/).

## License

MIT
