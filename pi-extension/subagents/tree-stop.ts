import { randomUUID } from "node:crypto";
import type { RunningSubagent, WatcherDependencies } from "./runtime.ts";
import { recordSubtreeNumericExit } from "./delegation-limits.ts";

/** Preserve numeric watcher evidence before the existing watcher can release a reservation. */
export function recordSubtreePollExit(poll: WatcherDependencies["pollForExit"], running: RunningSubagent, signal: AbortSignal, isCurrent: () => boolean): WatcherDependencies["pollForExit"] {
  return async (...args) => {
    const result = await poll(...args);
    if (running.onePhase && !running.cli && running.delegationReservation && result.completionEvidence === "exit-probe" && Number.isSafeInteger(result.exitCode)) {
      await recordSubtreeNumericExit(running.delegationReservation, running.id, result.exitCode, () => isCurrent() && running.trackingState !== "retained-uncertain" && !signal.aborted);
    }
    return result;
  };
}

/** Process-local coordination only. Bus delivery is not a receipt or authority. */
type Bus = { emit(channel: string, value: unknown): void; on(channel: string, handler: (value: any) => void | Promise<void>): () => void };
type Command = { id: string; generation?: string; kind: "probe" | "dispatch"; requestId: string; sessionFile: string; attempt: string; current?: () => boolean };
const COMMAND = "subagents.subtree-stop.command.v1";
const RESPONSE = "subagents.subtree-stop.response.v1";
const SAFE_CODES = new Set(["EACCES", "EPERM", "ENOENT", "EEXIST", "ENOSPC", "EIO", "EROFS", "EMFILE", "ENFILE", "ELOOP"]);
function safeErrorCode(cause: unknown): string | undefined {
  for (let depth = 0; cause instanceof Error && depth < 4; depth++, cause = cause.cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (typeof code === "string" && SAFE_CODES.has(code)) return code;
  }
  return undefined;
}

/** Owned by one extension session; close on shutdown or replacement. */
export function registerSubtreeOwner(bus: Bus, dispatch: (command: Command, signal: AbortSignal) => Promise<void>): () => void {
  const generation = randomUUID(), abort = new AbortController();
  let closed = false;
  const dispatched = new Set<string>();
  const unsubscribe = bus.on(COMMAND, async (message: Command) => {
    if (closed || !message || typeof message.id !== "string" || typeof message.requestId !== "string" || typeof message.sessionFile !== "string" || typeof message.attempt !== "string") return;
    if (message.kind === "probe") { bus.emit(RESPONSE, { id: message.id, generation, status: "ready" }); return; }
    if (message.kind !== "dispatch" || message.generation !== generation) return;
    const key = JSON.stringify([message.requestId, message.sessionFile, message.attempt]);
    if (dispatched.has(key)) return;
    if (dispatched.size >= 128) { bus.emit(RESPONSE, { id: message.id, generation, status: "uncertain" }); return; }
    // Claim before invoking async owner code. Duplicate bus delivery must not
    // start a second job, even while the first is still pending or failed.
    dispatched.add(key);
    try {
      await dispatch(message, abort.signal);
      if (!closed) bus.emit(RESPONSE, { id: message.id, generation, status: "accepted" });
    } catch (cause) {
      const code = safeErrorCode(cause);
      if (!closed) bus.emit(RESPONSE, { id: message.id, generation, status: "uncertain", ...(code ? { code } : {}) });
    }
  });
  return () => { if (closed) return; closed = true; abort.abort(); unsubscribe(); };
}

/** Probe waits a bounded census window; dispatch has a bounded, correlated reply. */
export async function notifySubtreeOwner(bus: Bus, input: { requestId: string; sessionFile: string; attempt: string; current?: () => boolean }, signal?: AbortSignal, timeoutMs = 2000): Promise<void> {
  if (signal?.aborted || (input.current && !input.current())) throw new Error("Subtree owner notification cancelled");
  const probeId = randomUUID(), dispatchId = randomUUID();
  const ready = new Set<string>(); let duplicates = false;
  let settle: ((result: { status: string; code?: string }) => void) | undefined;
  const unsubscribe = bus.on(RESPONSE, (value: any) => {
    if (!value || typeof value.generation !== "string") return;
    if (value.id === probeId && value.status === "ready") {
      if (ready.has(value.generation)) duplicates = true;
      ready.add(value.generation);
    } else if (value.id === dispatchId && ready.has(value.generation) && (value.status === "accepted" || value.status === "uncertain")) settle?.({ status: value.status, ...(value.status === "uncertain" && typeof value.code === "string" && SAFE_CODES.has(value.code) ? { code: value.code } : {}) });
  });
  try {
    bus.emit(COMMAND, { ...input, kind: "probe", id: probeId });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(done, Math.min(40, timeoutMs));
      function done() { signal?.removeEventListener("abort", abort); resolve(); }
      function abort() { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(new Error("Subtree owner probe cancelled")); }
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
    if (signal?.aborted || (input.current && !input.current())) throw new Error("Subtree owner notification cancelled");
    if (duplicates || ready.size !== 1) throw new Error("Subtree owner readiness missing or ambiguous");
    const generation = [...ready][0];
    const result = await new Promise<{ status: string; code?: string }>((resolve, reject) => {
      const timer = setTimeout(() => done({ status: "timeout" }), timeoutMs);
      function done(result: { status: string; code?: string }) { clearTimeout(timer); signal?.removeEventListener("abort", abort); settle = undefined; resolve(result); }
      function abort() { clearTimeout(timer); signal?.removeEventListener("abort", abort); settle = undefined; reject(new Error("Subtree owner dispatch cancelled; outcome uncertain")); }
      settle = done;
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      bus.emit(COMMAND, { ...input, kind: "dispatch", id: dispatchId, generation });
    });
    if (result.status !== "accepted") {
      const error = new Error("Subtree owner dispatch failed or uncertain") as NodeJS.ErrnoException;
      if (result.code) error.code = result.code;
      throw error;
    }
  } finally { unsubscribe(); }
}
