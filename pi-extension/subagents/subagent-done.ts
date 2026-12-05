/**
 * Extension loaded into sub-agents.
 * - Shows agent identity + available tools as a styled widget above the editor (toggle with Ctrl+Alt+O)
 * - Provides an `ask_question` tool for asking the parent orchestrator a question
 *
 * Subagents do NOT self-terminate via a tool. Auto-exit agents shut down
 * automatically when their agent loop ends (see the `agent_end` handler);
 * interactive agents end when the human exits the pane.
 *
 * `ask_question` keeps the session OPEN: it writes a `${sessionFile}.ask`
 * signal the parent's watcher picks up, parks the session in a "waiting" state
 * (auto-exit is suppressed for that turn via `awaitingAnswer`), and the parent
 * replies with subagent_message — which lands as the subagent's next turn.
 */
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Box, Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { assertUnmanagedNativeSession, openExistingDelegationTree, subtreeStopOwnerView, dispatchSubtreeWork, advanceSubtreeController, recordSubtreeCheckpointIntent, markSubtreeShutdown, type DelegationTree } from "./delegation-limits.ts";
import { notifySubtreeOwner } from "./tree-stop.ts";
import { createSubagentActivityRecorder } from "./activity.ts";

export function shouldMarkUserTookOver(agentStarted: boolean): boolean {
  return agentStarted;
}

/**
 * Number of child subagents this session itself still has in flight.
 *
 * When this extension is loaded inside a subagent that can spawn its own
 * children (e.g. a worker delegating to scout/researcher), `index.ts` runs in
 * the same process and publishes a live count through a shared process-global
 * symbol. A subagent that spawns children and then writes a "waiting for
 * results" message would otherwise auto-exit the instant that turn ends —
 * killing the session before its children report back. Reading this count lets
 * `agent_end` keep the session open until every child has finished and its
 * result has been delivered.
 *
 * Returns 0 when the spawning tools aren't loaded (scout/researcher, or a
 * standalone session), so those agents auto-exit exactly as before.
 */
export function runningChildrenCount(): number {
  const fn = (globalThis as any)[Symbol.for("pi-subagents/running-children-count")];
  if (typeof fn !== "function") return 0;
  try {
    const n = fn();
    return typeof n === "number" && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function shouldAutoExitOnAgentEnd(
  _userTookOver: boolean,
  messages: any[] | undefined,
): boolean {
  // Manual input should not strand an auto-exit subagent. If the latest agent
  // turn completed normally, close the session. Escape/abort still leaves it
  // open for inspection or another prompt.
  //
  // stopReason: "error" (e.g. exhausted retries on a provider overload) also
  // returns true — we want to shut down so the parent is woken up — but we
  // pair this with findLatestAssistantError() so the parent learns it was an
  // error, not a clean completion.
  if (messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role === "assistant") {
        return msg.stopReason !== "aborted";
      }
    }
  }

  return true;
}

export interface SubagentErrorInfo {
  errorMessage: string;
  stopReason: "error";
}

/**
 * If the last assistant message in the turn ended with `stopReason: "error"`
 * (typically auto-retry exhausted on an overload / rate limit / server error),
 * return its error info so the parent orchestrator can surface a clear
 * failure instead of silently treating the run as completed.
 *
 * Returns `null` when the latest assistant turn completed normally or was
 * aborted by the user (handled separately by shouldAutoExitOnAgentEnd).
 */
export function findLatestAssistantError(
  messages: any[] | undefined,
): SubagentErrorInfo | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (msg.stopReason !== "error") return null;
    const raw = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
    return {
      errorMessage: raw || "Subagent agent loop ended with stopReason=error (no errorMessage field).",
      stopReason: "error",
    };
  }
  return null;
}

export function parseDeniedTools(rawValue: string | undefined): string[] {
  return (rawValue ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

import { NativeAbortIdleError, NativeQuestionPendingError, NativeSubtreeRefusalError, publishQuestionNotification, startNativeReceiver, sendNativeCheckpoint, readNativeCheckpoint, type NativeCheckpoint } from "./native-messaging.ts";

export default function (pi: ExtensionAPI) {
  let toolNames: string[] = [];
  let denied: string[] = [];
  let expanded = false;

  // Read subagent identity from env vars (set by parent orchestrator)
  const subagentName = process.env.PI_SUBAGENT_NAME ?? "";
  const subagentAgent = process.env.PI_SUBAGENT_AGENT ?? "";
  const deniedToolsValue = process.env.PI_DENY_TOOLS;
  const autoExit = process.env.PI_SUBAGENT_AUTO_EXIT === "1";
  const recorder = createSubagentActivityRecorder({
    runningChildId: process.env.PI_SUBAGENT_ID,
    activityFile: process.env.PI_SUBAGENT_ACTIVITY_FILE,
  });

  function renderWidget(ctx: { ui: { setWidget: Function } }, _theme: any) {
    ctx.ui.setWidget(
      "subagent-tools",
      (_tui: any, theme: any) => {
        const box = new Box(1, 0, (text: string) => theme.bg("toolSuccessBg", text));

        const label = subagentAgent || subagentName;
        const agentTag = label ? theme.bold(theme.fg("accent", `[${label}]`)) : "";

        if (expanded) {
          // Expanded: full tool list + denied
          const countInfo = theme.fg("dim", ` — ${toolNames.length} available`);
          const hint = theme.fg("muted", "  (Ctrl+Alt+O to collapse)");

          const toolList = toolNames
            .map((name: string) => theme.fg("dim", name))
            .join(theme.fg("muted", ", "));

          let deniedLine = "";
          if (denied.length > 0) {
            const deniedList = denied
              .map((name: string) => theme.fg("error", name))
              .join(theme.fg("muted", ", "));
            deniedLine = "\n" + theme.fg("muted", "denied: ") + deniedList;
          }

          const content = new Text(
            `${agentTag}${countInfo}${hint}\n${toolList}${deniedLine}`,
            0,
            0,
          );
          box.addChild(content);
        } else {
          // Collapsed: one-line summary
          const countInfo = theme.fg("dim", ` — ${toolNames.length} tools`);
          const deniedInfo =
            denied.length > 0
              ? theme.fg("dim", " · ") + theme.fg("error", `${denied.length} denied`)
              : "";
          const hint = theme.fg("muted", "  (Ctrl+Alt+O to expand)");

          const content = new Text(`${agentTag}${countInfo}${deniedInfo}${hint}`, 0, 0);
          box.addChild(content);
        }

        return box;
      },
      { placement: "aboveEditor" },
    );
  }

  let userTookOver = false;
  let agentStarted = false;
  // Set when ask_question is called; suppresses auto-exit so the session stays
  // open while it waits for the orchestrator's reply. Correlated questions are
  // cleared only after durable evidence of the exact observed reply. Legacy
  // questions retain their input-based behavior.
  let awaitingAnswer = false;
  let correlatedWaiting = false;
  let pendingQuestionId: string | undefined;
  let nativeReceiver: ReturnType<typeof startNativeReceiver> | undefined;
  let nativeUI: ExtensionContext["ui"] | undefined;
  let subtree: { binding: NativeCheckpoint; tree: DelegationTree; abort: AbortController; receiverCurrent: () => boolean; checkpointId?: string; checkpointDelivery?: Promise<unknown>; shutdownStarted?: boolean } | undefined;
  let subtreeTurn = 0;
  function closeSubtree() { subtree?.abort.abort(); subtree = undefined; }
  let activeAbortContext: import("@mariozechner/pi-coding-agent").ExtensionContext | undefined;
  let activeAbortSignal: AbortSignal | undefined;
  // Snapshot contexts cannot safely bind an abort to the current run.
  const liveSignalContext = (ctx: unknown) => !!ctx && typeof Object.getOwnPropertyDescriptor(ctx, "signal")?.get === "function";
  const closeNativeReceiver = () => { activeAbortContext = undefined; activeAbortSignal = undefined; nativeReceiver?.stop(); nativeReceiver = undefined; };
  const nativeError = (error: Error, ref?: { requestId: string; reservationAttempt: string }) => {
    // Only fixed internal diagnostics and a bounded set of OS codes are safe;
    // SDK exception text can contain arbitrary user data or credentials.
    const known = new Set(["Could not start native messaging receiver", "Native receiver scan failed; pending delivery is uncertain", "Native observation persistence failed; delivery is uncertain", "Native SDK invocation failed", "Native receiver validation failed", "Native abort signal unavailable", "Subtree stop controller failed or uncertain; fence retained", "Subtree controller failure persistence uncertain", "Subtree shutdown invocation failed or uncertain; fence retained", "Invalid native messaging identity", "Unsafe native messaging session directory", "Unsafe native messaging session file", "Unsafe native messaging directory", "Unsafe native messaging record", "Malformed native messaging JSON record", "Malformed native receiver manifest", "Native receiver incarnation superseded", "Malformed or mismatched native envelope", "Malformed or mismatched native claim", "Conflicting native message identity", "Encoded native messaging record exceeds size limit"]);
    const codes = new Set(["EACCES", "EPERM", "ENOENT", "EEXIST", "ENOSPC", "EIO", "EROFS", "EMFILE", "ENFILE", "ELOOP"]);
    const details: string[] = []; let cause: unknown = error;
    for (let depth = 0; cause instanceof Error && depth < 4; depth++) {
      if (known.has(cause.message)) details.push(cause.message);
      const code = (cause as NodeJS.ErrnoException).code;
      if (typeof code === "string" && codes.has(code)) details.push(code);
      cause = cause.cause;
    }
    const identity = ref && /^[0-9a-f-]{36}$/.test(ref.requestId) && /^[a-zA-Z0-9_-]{1,128}$/.test(ref.reservationAttempt) ? ` (request ${ref.requestId}, participant ${ref.reservationAttempt})` : "";
    const message = `Native messaging receiver error${identity}: ${details.join(": ") || "unclassified error"}; inspect retained records before retrying`;
    // Let Pi render diagnostics without writing over the interactive editor.
    if (nativeUI) nativeUI.notify(message, "error");
    else console.error(message);
  };

  // Show widget + status bar on session start
  pi.on("session_start", (_event, ctx) => {
    nativeUI = ctx.hasUI ? ctx.ui : undefined;
    closeSubtree();
    closeNativeReceiver();
    recorder.sessionStart();
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    const attempt = process.env.PI_SUBAGENT_ID;
    if (sessionFile && attempt && ctx.sessionManager?.getSessionFile() === sessionFile) {
      try {
        let supportsAbort = false;
        try { supportsAbort = liveSignalContext(ctx); } catch (cause) { nativeError(new Error("Native abort signal unavailable", { cause })); }
        nativeReceiver = startNativeReceiver({ sessionFile, attempt, onError: nativeError, async dispatchWork(dispatch) {
          if (!process.env.PI_SUBAGENT_TREE_GRANT) { assertUnmanagedNativeSession(sessionFile); dispatch(); return; }
          const tree = await openExistingDelegationTree({ sessionFile, inherited: process.env.PI_SUBAGENT_TREE_GRANT });
          await dispatchSubtreeWork(tree, dispatch);
        }, async subtreeStop(binding, receiverCurrent) {
          if (subtree || awaitingAnswer || binding.sessionFile !== sessionFile || binding.attempt !== attempt || ctx.sessionManager?.getSessionFile() !== sessionFile) throw new NativeSubtreeRefusalError("Subtree request blocked by question, active request, or stale session");
          let tree: DelegationTree, view: Awaited<ReturnType<typeof subtreeStopOwnerView>>;
          try {
            tree = await openExistingDelegationTree({ sessionFile, inherited: process.env.PI_SUBAGENT_TREE_GRANT });
            view = await subtreeStopOwnerView(tree, binding.id);
            if (tree.rootSession !== binding.rootSession || tree.parentAttempt !== binding.reservationAttempt || view.binding?.runtimeAttempt !== attempt || view.binding?.incarnation !== binding.incarnation || view.binding.checkpointId !== null) throw new Error("Subtree request binding mismatch or already started");
          } catch (cause) { throw new NativeSubtreeRefusalError("Subtree request validation refused", { cause }); }
          const identity = { reservationAttempt: binding.reservationAttempt, runtimeAttempt: attempt, incarnation: binding.incarnation };
          await advanceSubtreeController(tree, binding.id, identity, ["unavailable"], "accepted", () => receiverCurrent() && !subtree && !awaitingAnswer && ctx.sessionManager?.getSessionFile() === sessionFile && process.env.PI_SUBAGENT_ID === attempt && process.env.PI_SUBAGENT_SESSION === sessionFile);
          if (!receiverCurrent()) throw new Error("Subtree receiver replaced after acceptance");
          const job: NonNullable<typeof subtree> = { binding, tree, abort: new AbortController(), receiverCurrent };
          subtree = job;
          void (async () => {
            const current = () => subtree === job && !job.abort.signal.aborted && receiverCurrent() && ctx.sessionManager?.getSessionFile() === sessionFile && process.env.PI_SUBAGENT_ID === attempt && process.env.PI_SUBAGENT_SESSION === sessionFile;
            try {
              await advanceSubtreeController(tree, binding.id, identity, ["accepted"], "dispatching", current);
              if (view.activeDescendants.length) {
                if (!current()) throw new Error("Subtree receiver replaced before dispatch");
                if (!pi.events) throw new Error("Subtree owner bridge unavailable");
                await notifySubtreeOwner(pi.events, { requestId: binding.id, sessionFile, attempt, current }, job.abort.signal, 10000);
              }
              await advanceSubtreeController(tree, binding.id, identity, ["dispatching"], "draining", current);
              const deadline = Date.now() + 30000;
              for (;;) {
                if (!current() || awaitingAnswer) throw new Error("Subtree checkpoint blocked or stale");
                const latest = await subtreeStopOwnerView(tree, binding.id);
                if (!latest.activeDescendants.length && !latest.unverifiedDescendants.length) break;
                if (Date.now() >= deadline) throw new Error("Subtree descendant drain deadline exceeded");
                await new Promise<void>(resolve => setTimeout(resolve, 50));
              }
              await advanceSubtreeController(tree, binding.id, identity, ["draining"], "checkpointing", current);
              const checkpointId = randomUUID();
              await recordSubtreeCheckpointIntent(tree, binding.id, { reservationAttempt: binding.reservationAttempt, runtimeAttempt: attempt, incarnation: binding.incarnation }, checkpointId, () => current() && !awaitingAnswer);
              if (!current()) throw new Error("Subtree receiver replaced before checkpoint");
              job.checkpointId = checkpointId;
              job.checkpointDelivery = sendNativeCheckpoint({ ...binding, id: checkpointId }, job.abort.signal, 10000);
              await job.checkpointDelivery;
              await advanceSubtreeController(tree, binding.id, identity, ["checkpointing"], "awaiting-report", current);
            } catch (cause) {
              try { await advanceSubtreeController(tree, binding.id, identity, ["accepted", "dispatching", "draining", "checkpointing"], "failed", current); }
              catch (persistenceCause) { nativeError(new Error("Subtree controller failure persistence uncertain", { cause: persistenceCause }), { requestId: binding.id, reservationAttempt: binding.reservationAttempt }); }
              nativeError(new Error("Subtree stop controller failed or uncertain; fence retained", { cause }), { requestId: binding.id, reservationAttempt: binding.reservationAttempt });
            }
          })();
        }, ...(supportsAbort ? { abortRequest() {
          const current = activeAbortContext, bound = activeAbortSignal;
          try {
            if (!current || !bound || !liveSignalContext(current) || current.sessionManager.getSessionFile() !== sessionFile || process.env.PI_SUBAGENT_SESSION !== sessionFile || process.env.PI_SUBAGENT_ID !== attempt || current.isIdle() || current.signal !== bound || bound.aborted) throw new NativeAbortIdleError("Native abort target is idle or stale");
          } catch { throw new NativeAbortIdleError("Native abort target is idle or stale"); }
          // No asynchronous gap between the live-signal check and invocation.
          current.abort();
        } } : {}), onAnswered(id) {
          if (pendingQuestionId === id) { pendingQuestionId = undefined; correlatedWaiting = false; awaitingAnswer = false; }
        }, send(text, kind) {
          if (awaitingAnswer && kind !== "reply") throw new NativeQuestionPendingError("Native guidance cannot answer a pending question; use a correlated native reply");
          pi.sendUserMessage(text, { deliverAs: "steer" });
        } });
      } catch (error) { nativeError(new Error("Could not start native messaging receiver", { cause: error })); }
    }
    const tools = pi.getAllTools();
    toolNames = tools.map((t) => t.name).sort();
    denied = parseDeniedTools(deniedToolsValue);

    renderWidget(ctx, null);
  });

  pi.on("input", (event) => {
    recorder.input();
    // Extension-generated guidance is not a human/terminal answer, including
    // when an earlier input handler delayed it until after ask_question.
    if (event?.source === "extension") return;
    // Only explicitly legacy questions use terminal input as an answer.
    // Managed correlated questions wait for the receiver's observation callback.
    if (!correlatedWaiting) awaitingAnswer = false;
    // Ignore the initial task message that starts an autonomous subagent.
    // Only inputs after the first agent run has started count as user takeover.
    if (!shouldMarkUserTookOver(agentStarted)) return;
    userTookOver = true;
  });

  pi.on("before_agent_start", () => {
    recorder.beforeAgentStart();
  });

  pi.on("agent_start", (_event, ctx) => {
    activeAbortContext = undefined; activeAbortSignal = undefined;
    try {
      const signal = liveSignalContext(ctx) ? ctx.signal : undefined;
      if (signal && !signal.aborted) { activeAbortContext = ctx; activeAbortSignal = signal; }
    } catch (cause) { nativeError(new Error("Native abort signal unavailable", { cause })); }
    try { nativeReceiver?.setAbortActive(!!activeAbortSignal); }
    catch (error) { closeNativeReceiver(); nativeError(new Error("Native receiver scan failed; pending delivery is uncertain", { cause: error })); }
    agentStarted = true;
    // Only a qualifying input can resolve a question. agent_start carries no
    // source and may belong to delayed extension guidance.
    recorder.agentStart();
  });

  // One final synchronous guard and shutdown invocation for both ordinary and
  // explicitly requested exits. No asynchronous gap follows the guard.
  function guardedShutdown(ctx: { shutdown(): void }, current: () => boolean): boolean {
    if (awaitingAnswer || runningChildrenCount() > 0 || !current()) return false;
    recorder.agentEndDone();
    ctx.shutdown();
    return true;
  }

  pi.on("agent_end", (event, ctx) => {
    activeAbortContext = undefined; activeAbortSignal = undefined;
    try { nativeReceiver?.setAbortActive(false); } catch (error) { closeNativeReceiver(); nativeError(new Error("Native receiver scan failed; pending delivery is uncertain", { cause: error })); }
    const messages = (event as any).messages as any[] | undefined;
    // Never shut down while this session still has work in flight:
    //  - awaitingAnswer: an ask_question is pending the orchestrator's reply.
    //  - runningChildrenCount(): this subagent spawned its own children and is
    //    waiting for their results (delivered as steered turns). Exiting now
    //    would strand those children and drop their results.
    // In both cases the session parks as `waiting` and resumes when the next
    // turn lands.
    const hasPendingChildren = runningChildrenCount() > 0;
    const shouldExit =
      !awaitingAnswer &&
      !hasPendingChildren &&
      autoExit &&
      !subtree &&
      shouldAutoExitOnAgentEnd(userTookOver, messages);

    if (shouldExit) {
      // Surface stopReason: "error" turns (auto-retry exhausted, provider
      // overload, etc.) to the parent via the .exit sidecar so the watcher
      // can report a clear failure with the underlying error message.
      // Without this the parent would only see exit code 0 and a stale
      // assistant message, mistaking the crash for a successful completion.
      const errorInfo = findLatestAssistantError(messages);
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      if (errorInfo && sessionFile) {
        try {
          writeFileSync(
            `${sessionFile}.exit`,
            JSON.stringify({
              type: "error",
              errorMessage: errorInfo.errorMessage,
              stopReason: errorInfo.stopReason,
            }),
          );
        } catch {
          // Best effort — even without the sidecar, watcher's session-file
          // fallback can still recover the errorMessage.
        }
      }

      if (guardedShutdown(ctx, () => autoExit && !subtree && shouldAutoExitOnAgentEnd(userTookOver, messages))) return;
    }

    recorder.agentEndWaiting();
    if (autoExit) {
      // Reset any recorded manual input marker. Auto-exit is decided by whether
      // the latest agent turn completed normally, not by who initiated it.
      userTookOver = false;
    }
  });

  pi.on("agent_end", (event, ctx) => {
    const job = subtree;
    const messages = (event as any).messages;
    const latestAssistant = Array.isArray(messages) ? [...messages].reverse().find((message: any) => message?.role === "assistant") : undefined;
    if (!job?.checkpointId || job.shutdownStarted || awaitingAnswer || runningChildrenCount() > 0 || latestAssistant?.stopReason !== "stop") return;
    const turn = subtreeTurn;
    const current = () => subtree === job && subtreeTurn === turn && !job.abort.signal.aborted && job.receiverCurrent() && ctx.sessionManager?.getSessionFile() === job.binding.sessionFile && process.env.PI_SUBAGENT_ID === job.binding.attempt && process.env.PI_SUBAGENT_SESSION === job.binding.sessionFile && !awaitingAnswer && runningChildrenCount() === 0 && ctx.isIdle();
    job.shutdownStarted = true;
    // The SDK may not expose idle until after this event listener returns.
    // Do not block agent_end while waiting for that transition.
    void (async () => {
      try {
        if (!job.checkpointDelivery) throw new Error("Subtree checkpoint delivery unavailable");
        await job.checkpointDelivery;
        if (!readNativeCheckpoint({ ...job.binding, id: job.checkpointId! }).report) { job.shutdownStarted = false; return; }
        const deadline = Date.now() + 10000;
        while (!current()) {
          if (subtree !== job || subtreeTurn !== turn || job.abort.signal.aborted || !job.receiverCurrent()) throw new Error("Subtree shutdown context changed");
          if (Date.now() >= deadline) throw new Error("Subtree shutdown idle deadline exceeded");
          await new Promise<void>(resolve => setTimeout(resolve, 25));
        }
        const identity = { reservationAttempt: job.binding.reservationAttempt, runtimeAttempt: job.binding.attempt, incarnation: job.binding.incarnation };
        await markSubtreeShutdown(job.tree, job.binding.id, identity, "intent", current);
        if (!guardedShutdown(ctx, current)) throw new Error("Subtree shutdown context changed after intent");
        await markSubtreeShutdown(job.tree, job.binding.id, identity, "invoked", current);
      } catch (cause) { nativeError(new Error("Subtree shutdown invocation failed or uncertain; fence retained", { cause }), { requestId: job.binding.id, reservationAttempt: job.binding.reservationAttempt }); }
    })();
  });

  pi.on("turn_start", (event) => {
    subtreeTurn++;
    recorder.turnStart((event as any).turnIndex);
  });

  pi.on("turn_end", (event) => {
    recorder.turnEnd((event as any).turnIndex);
  });

  pi.on("before_provider_request", () => {
    recorder.beforeProviderRequest();
  });

  pi.on("after_provider_response", () => {
    recorder.afterProviderResponse();
  });

  pi.on("message_update", (event) => {
    recorder.messageUpdate((event as any).assistantMessageEvent?.type);
  });

  pi.on("tool_execution_start", (event) => {
    recorder.toolExecutionStart((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_call", (event) => {
    recorder.toolCall((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_execution_update", (event) => {
    recorder.toolExecutionUpdate((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_result", (event) => {
    recorder.toolResult((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_execution_end", (event) => {
    recorder.toolExecutionEnd((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("message_end", async (event) => {
    try { await nativeReceiver?.observe(event.message); }
    catch (error) { nativeError(new Error("Native observation persistence failed; delivery is uncertain", { cause: error })); }
  });

  const invalidateAbortTurn = () => {
    closeSubtree();
    activeAbortContext = undefined; activeAbortSignal = undefined;
    try { nativeReceiver?.setAbortActive(false); } catch (error) { closeNativeReceiver(); nativeError(new Error("Native receiver scan failed; pending delivery is uncertain", { cause: error })); }
  };
  pi.on("session_before_switch", invalidateAbortTurn);
  pi.on("session_before_fork", invalidateAbortTurn);
  pi.on("session_before_tree", invalidateAbortTurn);

  pi.on("session_shutdown", (event) => {
    closeSubtree();
    closeNativeReceiver();
    recorder.sessionShutdown((event as any).reason);
  });

  // Toggle expand/collapse with Ctrl+Alt+O
  pi.registerShortcut("ctrl+alt+o", {
    description: "Toggle subagent tools widget",
    handler: (ctx) => {
      expanded = !expanded;
      renderWidget(ctx, null);
    },
  });

  pi.registerTool({
    name: "ask_question",
    label: "ask_question",
    description:
      "Ask the orchestrator (the parent agent that spawned you) a single question and pause until they reply. " +
      "Use this when requirements are ambiguous, a decision would materially affect your work, you're blocked, " +
      "or you need information or confirmation only the orchestrator has. Prefer asking over guessing. " +
      "Your session stays open while you wait — the answer arrives as your next message, then you continue. " +
      "Ask exactly one question per call; make separate calls for unrelated questions.",
    promptSnippet:
      "Use this tool to ask the orchestrator one clarifying, missing-requirement, preference, or decision question before continuing — instead of guessing.",
    promptGuidelines: [
      "Ask exactly one question per tool call.",
      "If you need answers to multiple things, make separate ask_question calls instead of bundling them.",
      "Prefer this tool over guessing when requirements, preferences, or implementation choices are unclear.",
      "Use it when multiple valid paths exist and the right one depends on the orchestrator's intent.",
      "Give enough context in the question that the orchestrator can answer without re-reading your whole task.",
      "After asking, stop and wait — the reply will arrive as your next message.",
    ],
    parameters: Type.Object({
      question: Type.String({
        description:
          "The single freeform question to ask the orchestrator. Include enough context to answer it directly.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const sessionFile = process.env.PI_SUBAGENT_SESSION;
      if (!sessionFile) {
        throw new Error(
          "ask_question is only available in subagent contexts. " +
            "PI_SUBAGENT_SESSION environment variable is not set.",
        );
      }

      // Keep the session open: suppress auto-exit for this turn and park in the
      // "waiting" phase. The parent's watcher picks up the `.ask` signal and
      // notifies the orchestrator, who replies via subagent_message.
      const askData = {
        name: process.env.PI_SUBAGENT_NAME ?? "subagent",
        agent: process.env.PI_SUBAGENT_AGENT ?? "",
        question: params.question,
      };
      if (process.env.PI_SUBAGENT_ID) {
        if (!nativeReceiver) throw new Error("Native question receiver unavailable; cannot safely ask a correlated question");
        if (typeof params.question !== "string" || !params.question.trim() || Buffer.byteLength(params.question) > 16 * 1024) throw new Error("Invalid question: must be nonempty and at most 16 KiB");
        // An interrupted publication may leave a durable partial pointer. Keep
        // the child parked rather than treating subsequent terminal input as an answer.
        correlatedWaiting = true;
        awaitingAnswer = true;
        const question = nativeReceiver.askQuestion(askData);
        pendingQuestionId = question.questionId;
        awaitingAnswer = true;
        recorder.askQuestion();
        publishQuestionNotification(question);
      } else {
        if (awaitingAnswer) throw new Error("A legacy question is already pending");
        awaitingAnswer = true;
        recorder.askQuestion();
        writeFileSync(`${sessionFile}.ask`, JSON.stringify({ ...askData, legacy: true }));
      }

      return {
        content: [
          {
            type: "text",
            text:
              "Question sent to the orchestrator. Stop here and wait — do not continue working or " +
              "assume an answer. Their reply will arrive as your next message.",
          },
        ],
        details: { question: params.question, ...(pendingQuestionId ? { questionId: pendingQuestionId } : { legacy: true }) },
      };
    },

    renderCall(args, theme) {
      const text =
        theme.fg("toolTitle", theme.bold("ask_question ")) +
        theme.fg("muted", String((args as any).question ?? ""));
      return new Text(text, 0, 0);
    },
  });

}
