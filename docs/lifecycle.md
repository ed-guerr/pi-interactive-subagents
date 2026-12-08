# Lifecycle, messaging and recovery

[← README](../README.md) · [Results](results.md) · [Compatibility](compatibility.md)

## Messaging, questions and resume

`subagent_message` addresses a child by its unique name within the parent session. The name remains registered after completion.

| Target / input | Behaviour |
| --- | --- |
| Open native Pi, delivery omitted | Native guidance, preserving newlines and awaiting a runtime receipt |
| Explicit `delivery: "native"` | Currently tracked native target only; never resumes or falls back |
| `questionId` supplied, delivery omitted or native | Correlated native reply; exact current pending ID required; no resume |
| Explicit `delivery: "terminal"` | External CLI only: unconfirmed pane typing; newlines flattened; rejected for Pi children or any `questionId` |
| Open external CLI, delivery omitted | Terminal typing |
| Finished registered native Pi, delivery omitted | Resume with the message as a new autonomous attempt; result arrives later |

Native delivery waits up to two seconds for an exact `runtime-observed` receipt. This means the child extension saw the marked user message at its public lifecycle event, not transcript persistence or model understanding. A timeout or cancellation after publication is **uncertain** and does not revoke the message. Do not automatically retry. Messages must fit both raw and encoded record limits; heavily escaped text may be rejected before publication.

Explicit native delivery rejects external CLI, incompatible legacy or finished targets. Pi children cannot be messaged through terminal delivery, including via a registry alias. This prevents a question arising between a parent preflight check and terminal injection from bypassing the native receiver's guard. Ordinary work addressed to a fenced subtree-stop descendant is also rejected; a matching correlated answer remains permitted.

### Questions

A native child can ask one freeform `ask_question` at a time. It parks as `waiting` instead of auto-exiting; different children may have pending questions in parallel. The parent receives an exact question ID and reply hint. Use [the correlated reply example](../README.md#answer-a-question).

- Replies require the exact `questionId`; it selects native delivery automatically. Explicit `delivery: "native"` remains accepted, while terminal delivery with an ID is rejected.
- Without an ID, a native message is guidance and is refused before publication when a durable question is pending. The error includes its validated ID and a corrected invocation. If a question arises after publication, the child still refuses guidance and retains a failed receipt. A corrupt or partial question record is uncertainty, not permission to send.
- Terminal text, checkpoint guidance and abort requests do not answer a correlated question.
- A question becomes answered only when the runtime observes the matching reply, including an early reply before the child parks.
- Reply intent is exclusive. If delivery/receipt is uncertain, inspect retained records rather than sending another answer automatically.
- A restarted receiver has a new incarnation. Old questions remain historical and are not automatically resumed or resent.

A managed native child without a capable receiver cannot ask a correlated question. Older children may use a legacy question path with terminal-answer semantics; the current native-only Pi messaging tool does not provide that compatibility transport. Use a compatible parent/child installation rather than downgrading replies or changing the running installation underneath a child. Receivers lacking the capability reject native replies. If no answer arrives, the session stays open.

### Resume and retained permissions

Each parent keeps `artifacts/<sessionId>/subagent-registry.json`, mapping names to session files; nested delegators have their own registries. Resume requires the registered session and retained loadout. Missing names/files, pre-loadout sessions, external CLI and unknown runners are refused.

`<session>.loadout.json` retains the resolved tools, backing extensions, model, thinking level, system prompt, spawn whitelist and cwd. Resume reconstructs that loadout, preserves role identity and any structured-output contract, and does not adopt later definition edits or expand older allowlists with new tools. Result output belongs to the new attempt, not an earlier response.

`auto-exit: false` leaves an open session between turns; ending a turn is not a finished-session resume. For normal autonomous completion use `auto-exit: true`. Unanswered questions, running children and aborted/escaped turns can leave sessions open. Manual input alone does not suppress later normal auto-exit. There is no “done” tool.

## Status and watcher uncertainty

`subagent_status({ name? })` provides bounded, on-demand inspection of cached records owned by the current parent. Omit `name` to inspect its tracked children. Shortened display fields are identified in `truncatedFields`.

A missing record means **not tracked**, not finished or stopped. Cached activity/backend hints do not verify OS process identity or liveness and do not authorize termination. Results arrive automatically; polling is unnecessary.

If a watcher fails or is cancelled, the runtime retains the attempt as `retained-uncertain` rather than closing the surface or treating it as finished. The widget marks it uncertain without presenting cached activity as current; status reports unknown process state. Control and resume are refused pending manual inspection/reconciliation. Reloading does not establish exit, and this in-process guard is not a durable cross-parent lease.

For Rex one-phase panes, probes distinguish a running child, numeric exit, missing pane and unknown observation; malformed responses and backend failures remain actionable errors. If neither the process probe nor screen capture provides observation for 60 continuous seconds, polling stops through that retained-uncertain path. Known-running evidence or successful screen capture resets the recovery window; readable screen text is not exit proof. The grace is checked between bounded backend calls, not a hard wall-clock deadline. No pane close, workspace-claim release or delegation-slot reclamation is authorized by observation loss. The separate 30-second sidecar exit-confirmation grace and backends without an exit probe are unchanged.

### Dismiss uncertain widget rows

Parent UI commands can hide clutter without resolving the attempt:

```text
/subagents dismiss worker-name
/subagents dismiss --all
/subagents show dismissed
```

Use the exact child name, including spaces. To dismiss a child literally named
`--all`, use `/subagents dismiss -- --all`. Active children cannot be dismissed;
unknown or ambiguous names are refused. Bulk dismissal affects only the current
parent's uncertain attempts.

When other rows remain visible, the header includes a compact `N dismissed
unresolved` count. Dismissing the last visible row removes the widget entirely;
`show dismissed` restores the rows. A replacement attempt never inherits the old
attempt's dismissal, even if its name is reused. Visibility choices are
in-memory only and are not written to disk.

Dismissal does **not** remove tracking, terminate a process, mark completion,
release workspace claims/delegation slots or change control/resume/auto-exit
guards. It cannot unblock a retained workspace or admission limit.
`subagent_status` still exposes dismissed attempts; inspect and reconcile them
before an explicit recovery decision. These are human display commands, not
additional child tools or a cleanup mechanism.

## Delegation-tree limits

See the [policy example](../README.md#limits-and-lifecycle-controls). All fields are required: `version: 1`, `maxActive`, `maxDepth`, `maxTotalLaunches`. Limits must be integers from **0 through 4096**; zero denies the corresponding admission.

- Root depth is `0`; direct children have depth `1`.
- Active counts include managed reservations and attempts, not OS processes.
- Initial launches and resumes consume the cumulative budget. Resume preserves depth and resolved permissions.
- Independent roots have independent budgets. Policy is pinned to a root session, not reloaded when its file changes or disappears.
- An initially unconfigured root stays unconfigured; legacy descendants are not retroactively adopted.
- Managed external CLI runners and pre-created surfaces are rejected rather than treated as native Pi equivalents.

Versioned state and an anchor live alongside the root session; managed children retain their inherited grant and exact loadout. State is bounded to **4096 attempts** and **2 MiB per state file**, whichever is reached first. These are cooperative delegation limits, not an OS sandbox or control of arbitrary shell processes.

Interrupted launches, failed dispatches, watcher cancellation, missing state and abandoned locks can leave admission blocked or uncertain. There is no automatic slot reclamation or stale-lock cleanup. Only a numeric one-phase pane-program exit probe releases its own reservation; screen sentinels, sidecars, two-phase shell completions and watcher failures retain uncertain slots. Even that numeric evidence does not prove all descendant OS processes stopped.

## Active-turn abort

```typescript
subagent_stop({ name: "worker", action: "abort-request" });
```

Both fields are required. This requests the public Pi SDK abort for a currently tracked native child's **active turn**, not termination of an idle session. Finished, idle/stale, external CLI and incompatible receivers are rejected without resume or terminal fallback. See [host compatibility](compatibility.md#host-and-runner-capabilities).

`abort-invoked` means only that the child's public SDK `abort()` returned normally. It does not establish tool completion, process/descendant exit, persistence, shutdown, task cancellation or rollback. Tools ignoring cancellation and blocked synchronous code may continue; partial mutations remain.

The receiver binds the request's turn nonce to the current run signal and checks that the same non-aborted signal is current immediately before invocation. The host may clear queued steering/follow-ups and restore their text to the editor; there is no queue-preservation promise. A previously observed message is not proof of later execution.

## Checkpoint and managed-tree drain

```typescript
subagent_stop({ name: "worker", action: "checkpoint-drain", scope: "tree" });
subagent_stop({ action: "checkpoint-status", requestId: "<returned request ID>" });
```

The request requires a currently owned managed native Pi child, `name` and `scope: "tree"`. Unmanaged/external children are unsupported. Before delivery it persists a fence against **all new managed spawn and resume admissions in the delegation tree, including siblings**, then requests a best-effort checkpoint from the named child. Existing workspace permissions are unchanged.

The bounded final-response report is an agent assertion, not verified workspace evidence. Exactly one visible text block may be accompanied by thinking blocks; reasoning is not persisted as the report. Ambiguous/unsupported response shapes are not accepted as a checkpoint.

Status separates persisted fence, request, receipt, first report, conflict state and managed active count. **Drained means zero active managed child attempts**, not settlement of the root, workspace, unmanaged descendants or OS processes. Checkpoint status does not establish numeric process exit; uncertain/already-admitted work stays counted until lifecycle evidence permits release.

## Cooperative managed-subtree stop

```typescript
subagent_stop({ name: "worker", action: "subtree-stop-request", scope: "tree" });
subagent_stop({ action: "subtree-stop-status", requestId: "<returned request ID>" });
```

This targets the currently owned managed native child and its managed descendants. The caller and siblings are **not** stop targets: existing sibling work and correlated replies remain available. As with drain, the persisted admission fence applies to the **whole tree**, including caller and siblings. New attempts are blocked; already-admitted or SDK-queued work is not recalled. Ordinary guidance to fenced descendants is rejected, but their matching question replies remain available.

Each participating owner coordinates its children first. After its fenced descendants release their managed reservations with numeric exit evidence, the participant requests its own checkpoint and, after a report and guarded idle checks, invokes public SDK shutdown. A leaf can participate without the delegation-owner extension only if its authenticated record proves it has no managed descendants to coordinate.

Missing, ambiguous, stale or unsupported owners, unbound descendants, invalid grants, pending questions and unsupported children can leave the request refused or uncertain. No terminal/external fallback, tool expansion or schema/loadout weakening is performed.

Status exposes participant progress in model-visible JSON; it does not include checkpoint report bodies there. The tool's structured details retain fuller checkpoint evidence. Participants distinguish controller phase, managed active state, binding, checkpoint, delivery receipts, shutdown invocation, numeric exit and report availability/conflict. These are separate facts—not interchangeable success states.

For both checkpoint and subtree status, `reportConflict: "confirmed"` requires a valid conflict record; `"unknown"` does **not** mean no conflict, including after restart. Neither status proves structured-result validity, successful checks, workspace settlement or exit of an entire OS process tree.

## Uncertainty and recovery

**Tree fences persist after drain/stop, cancellation, timeout, partial delivery, failure and restart. There is no automatic unlock, retry or replay.** A checkpoint request is not cancellation or rollback. SDK shutdown invocation is not process exit; human input, unmanaged descendants and external processes remain outside this coordination.

If an operation fails or becomes uncertain:

1. Preserve the request ID, safe artifact references and reported error. Do not delete session-adjacent loadout, grant, result, inbox or fence records while work may still exist.
2. Inspect the appropriate status and retained records within your authorization. Distinguish absence, corruption, receipt, report, shutdown invocation and numeric exit.
3. Reconcile ownership and actual work before an explicit recovery decision. An absent receipt does not prove a mutation failed; a missing grant does not permit downgrading a managed child to unmanaged.
4. Do not automatically resend messages, relaunch writers, clear locks/fences, remove panes or assume restart made cleanup safe.

Native records and managed writer coordination are same-user mechanisms, not OS isolation or a durable exclusive lease across parent processes. See [result evidence](results.md#what-the-evidence-means) and [troubleshooting](compatibility.md#troubleshooting).
