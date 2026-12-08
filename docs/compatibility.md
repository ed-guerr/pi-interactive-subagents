# Compatibility, configuration and troubleshooting

[← README](../README.md) · [Results](results.md) · [Lifecycle](lifecycle.md)

## Host and runner capabilities

Terminal backend (Rex/tmux), child runner (native Pi/external CLI) and Pi SDK capabilities are separate choices. A pane existing does not mean every lifecycle operation is supported.

| Capability | Requirements / boundary |
| --- | --- |
| Basic pane delegation | Pi in tmux or Rex; a known permitted agent definition |
| Native messages and correlated replies | Open native Pi child with a compatible receiver; no terminal fallback |
| Resume after completion | Registered native Pi session with retained resolved loadout; external CLI/unknown runners unsupported |
| Structured output | Native Pi; accepted supported draft-07 schema and functioning validator |
| Delegation budgets, checkpoint/drain, subtree stop | Authenticated managed native Pi tree; pre-created surfaces/external CLI unsupported |
| Active-turn abort | Compatible native receiver exposing a live current-run signal accessor; active target turn |
| Managed workspaces | Restricted non-spawning native Pi child; reuse/resume require Rex numeric exit evidence; [ownership and review restrictions](workspaces.md) apply |
| Host checks and freshness | Trusted parent at the original repository root with project-trust API; explicit source-root configuration; advisory observation, not isolation |

The inspected **Earendil Pi 1.7** SDK exposes the live signal accessor needed for abort. The repository's **Mario Pi 0.65** SDK snapshots that signal and is unsupported for abort requests: its receiver omits the capability and requests fail before publication. Ordinary native guidance and correlated replies remain available. Do not infer support for other versions solely from a version number or substitute terminal cancellation when native abort is refused.

Bounded user-operated Pi 1.7.0/Rex smokes covered conversation/resume, subtree stop with sibling survival, and active-turn abort followed by recovery. These were user-reported observations, not independent transcript or OS-process attestation, and do not establish other backend/provider/version combinations. Genuine-error notification rendering was not visually exercised live; focused tests and review cover the routing. Fixture/unit coverage is not live-backend acceptance. See [developer integration procedures](../test/integration/README.md) for test scope and prerequisites; this reference is not permission to launch probes or cleanup.

Managed-workspace release evidence includes bounded public native Pi 1.7.0/Rex create, resume, review, host-check and freshness workflows, with production record validation. It does not certify SDK 0.65 child writes or other backend/version combinations. A failed initial freshness smoke was corrected and a separate final smoke passed; neither establishes escaped-descendant settlement. Historical uncertain process and deleted-fixture evidence remains unresolved. The unit entry covers `test/test.ts`, not every test or backend.

## Terminal selection and launch

- **Rex:** selected when `$REX_BLOCK` is set; children open as named blocks in the parent's session.
- **tmux:** selected when `$TMUX` is set and Rex is not selected.
- **Both present:** Rex wins, including tmux nested inside Rex.

Override selection with `PI_SUBAGENT_MUX=rex` or `PI_SUBAGENT_MUX=tmux`.

The tmux path splits a shell, waits for readiness, then types the command. The shell stays alive after agent exit; a `__SUBAGENT_DONE_<code>__` screen sentinel supplies legacy completion evidence. If slow shell startup drops commands, `PI_SUBAGENT_SHELL_READY_DELAY_MS=2500` raises the default **500 ms** readiness delay; diagnose the startup issue before changing it.

Rex uses a one-phase launch: `rex split --keep-open -- bash <script>`. The script is the pane program and exits with the agent's code. The extension reads `process.last_exit` as its numeric exit probe; a screen sentinel remains a legacy fallback. Resume uses the same strategy. Legacy screen evidence is weaker than the numeric exit evidence required to release managed reservations; do not equate the two.

A provider-error sidecar describes agent outcome, not process exit. For one-phase children the watcher preserves that error and uses a 30-second grace period for numeric exit confirmation, plus bounded backend-probe latency; a zero process exit does not turn a provider failure into success. Confirmed exit permits normal reservation/claim release. If confirmation remains unavailable, the watcher retains the pane, tracking and ownership as uncertain rather than closing the pane or freeing slots. Inspect and reconcile the retained attempt; do not raise limits or clear claims to bypass uncertainty. This does not automatically repair previously stranded attempts.

Both backends rebalance panes after spawn/exit, with debouncing. Rex equalizes pure horizontal tiled chains using `session.view` and `session.resize_pane`; vertical/mixed user layouts are left alone. tmux uses `SUBAGENT_TMUX_LAYOUT` in `pi-extension/subagents/tmux.ts`, default `even-horizontal` (other tmux named layouts may be selected).

## Tool access and extension contracts

Declare an explicit `tools` allowlist for restricted agents. Built-ins include `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls`. Extension-backed tools include `safe_bash`, `web_search`, `web_fetch`, `video_extract`, `youtube_search` and `google_image_search`; listing a tool requires an available compatible backing extension.

Restricted children launch with `--no-extensions` and the resolved `--tools` list, reloading only tool-backing extensions. Framework question controls are included; a non-empty `subagent_agents` grants the delegation/message/stop/list/status toolset and restricts nested spawn targets. Omitting a tool list must not be treated as a read-only security boundary. Tool restrictions are not filesystem or OS isolation.

Resolved permissions survive resume. Newly granted coordinators receive status/stop support; old retained allowlists are not broadened on resume. A public spawn always requires a known permitted role—omitting `agent` is not a route to unrestricted execution.

Extensions may register a tool provider using `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global. Role `cwd` selects target project context/configuration, and a target-local `.pi/agent/` takes precedence over the parent's config directory; it does not override the child's resolved tool/extension restrictions.

### Child identity environment

`buildSubagentEnvParts()` supplies the common launch/resume identity contract. Extensions consuming these variables must tolerate absence where specified; do not manually forge grants to recover a failed launch.

| Variable | Contract |
| --- | --- |
| `PI_SUBAGENT` | Always `1` for child Pi processes, including internal fork/legacy paths. Human-question extensions should avoid opening parent-style dialogs here; use child `ask_question` escalation |
| `PI_SUBAGENT_AGENT` | Profile identity; legacy/internal paths may omit it |
| `PI_SUBAGENT_ALLOWED` | Nested-spawn whitelist when granted |
| `PI_SUBAGENT_STATUS_ALLOWED` | `0`/`1`, derived from the captured tool allowlist; null/old allowlists deny status; launches clear inherited grants |
| `PI_SUBAGENT_TREE_GRANT` | Runtime-propagated inherited managed-tree grant reference; do not forge or replace it |
| `PI_CODING_AGENT_DIR` | Config-directory propagation; target-local `.pi/agent/` wins |
| Bookkeeping | `PI_SUBAGENT_NAME`, `PI_SUBAGENT_SESSION`, `PI_SUBAGENT_ID`, `PI_SUBAGENT_ACTIVITY_FILE`, `PI_SUBAGENT_AUTO_EXIT`, `PI_SUBAGENT_SURFACE` (launch-only surface bookkeeping) |

## Widget and compaction configuration

Copy `config.json.example` to package-root `config.json` (gitignored):

```json
{
  "status": { "enabled": true },
  "compactionWatch": { "enabled": true, "warnAt": 6, "ceilingAt": 20 }
}
```

Runtime activity snapshots show `starting`, `active` (turn/provider/tool work), `waiting` (open for input/another stage), `stalled` (no valid snapshot for too long), or `running` (fallback). Retained uncertain attempts are marked separately; none of these labels verifies OS liveness. Child tools widgets toggle with `Ctrl+Alt+O`; completion messages expand with `Ctrl+O`.

`interactive` controls whether stall/recovery transitions wake the parent; user-driven agents normally stay quiet while their widget updates. The default is the inverse of `auto-exit`.

Compaction watch is enabled by default for non-interactive Pi children and requires status tracking. Interactive agents are left alone.

- At **6 compactions**, then every additional **6** by default, guidance asks the child to update `.tmp/<name>/state.md` with hypotheses, evidence and its next action. The first checkpoint directs a stuck agent to ask a question; later ones direct it to stop and ask if there is no new evidence.
- At **20 compactions** by default, a one-shot parent notification and child guidance request a final state update and escalation through `ask_question`.
- These are instructions and heuristics, **not enforced execution limits or automatic process termination**. Frequent compaction alone does not prove a stall; existing child tools are not expanded to write a checkpoint.

Set `compactionWatch.enabled: false` to disable interventions without disabling status. `warnAt` and `ceilingAt` must be positive integers with `ceilingAt > warnAt`.

## Troubleshooting

| Observation | Check / next safe action |
| --- | --- |
| Agent finishes speaking but stays open | Check `auto-exit`, pending questions, running children and whether the turn was aborted. “Return” ends a turn, not necessarily a session |
| Native guidance refused while waiting | Use the error/notification's exact `questionId`; it selects native reply delivery automatically. Unrelated guidance is not its answer |
| Native delivery unavailable | Check runner/receiver capability; do not silently substitute terminal typing or resume. Pi terminal delivery is rejected even without a pending question; legacy terminal-answer questions need compatible parent/child versions |
| Abort says idle/stale or unsupported | It targets an active turn on a compatible host, not idle-session shutdown. Pause; no blind retry/fallback |
| Receipt timeout / unknown delivery | Publication may already have happened. Preserve references and reconcile rather than resending automatically |
| Launch/resume blocked after tree control | The persistent whole-tree admission fence may be active; inspect exact request status, do not remove it automatically |
| Widget says uncertain / status is missing | Rex one-phase watchers stop polling after 60 seconds of continuous process/screen observation loss. Monitoring loss or absent tracking does not prove exit. Preserve work and reconcile ownership; no automatic claim/slot reclamation |
| Uncertain rows clutter the widget | `/subagents dismiss <name>` or `dismiss --all` hides them; `show dismissed` restores them. The last dismissal removes the widget, not tracking, ownership or admission guards |
| Result JSON invalid/unavailable | Inspect verification reason and supported schema boundary; do not silently weaken validation |

Pending-question refusals detected before publication allocate no inbox records. If a question appears after publication, the receiver retains a failed receipt without misleading generic SDK-failure diagnostics. Genuine native failures use sanitized Pi UI error notifications where available, with stderr reporting when headless. Neither a quiet editor nor receipt alone establishes success.

For persistence/ownership uncertainty, follow [recovery precautions](lifecycle.md#uncertainty-and-recovery). Do not delete uncertain work, clear grants or assume removing a pane stopped its processes.
