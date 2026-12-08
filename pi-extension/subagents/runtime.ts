import { existsSync, readFileSync, unlinkSync, constants, openSync, closeSync, readSync, writeSync, fstatSync, fsyncSync, linkSync, realpathSync, lstatSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { findLastAssistantMessage, getNewEntries, getSessionId, summarizeSessionStats, type SessionEntry, type SessionStats } from "./session.ts";
import type { ExitProbe, PollOptions, PollResult } from "./mux.ts";
import type { SubagentStatusState } from "./status.ts";
import type { SubagentActivityState } from "./activity.ts";
import { finishDelegation, type DelegationReservation } from "./delegation-limits.ts";
import { releaseWorkspaceClaim, type WorkspaceClaim } from "./workspace-lifecycle.ts";

export interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  /** Actual response/capture, never a generated fallback or provider error. */
  output?: string;
  outputKind?: "assistant" | "cli-capture" | "missing";
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  claudeSessionId?: string;
  exitCode: number;
  /** Only set when PollResult reported a code; it is not OS-exit proof. */
  reportedExitCode?: number;
  providerErrorFromSession?: boolean;
  assistantAborted?: boolean;
  transcript?: CliTranscript;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
}

/** Follow the existing last-assistant extraction order, but do not classify
 * its generated provider-error fallback as assistant output. */
export function extractAssistantEvidence(entries: SessionEntry[]): { output?: string; providerError: boolean; aborted?: boolean } {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as any;
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const text = entry.message.content.filter((block: any) => block.type === "text" && typeof block.text === "string" && block.text.trim() !== "").map((block: any) => block.text).join("\n");
    const providerError = entry.message.stopReason === "error";
    const aborted = entry.message.stopReason === "aborted";
    if (text.trim()) return { output: text, providerError, ...(aborted ? { aborted: true } : {}) };
    if (providerError || aborted) return { providerError, ...(aborted ? { aborted: true } : {}) };
  }
  return { providerError: false };
}

/** Inspect an already-captured attempt snapshot; never fall back past its newest assistant. */
export function extractStructuredFinalResponse(entries: SessionEntry[], start: number, end: number): { status: "available"; text: string } | { status: "unavailable"; reason: string } {
  const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
  if (!Array.isArray(entries) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > entries.length) return unavailable("boundary");
  for (let i = end - 1; i >= start; i--) {
    const entry: any = entries[i];
    if (!entry || typeof entry !== "object" || typeof entry.type !== "string") return unavailable("malformed-entry");
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (!message || typeof message !== "object" || typeof message.role !== "string") return unavailable("malformed-message");
    if (message.role !== "assistant") return unavailable("newer-non-assistant-message");
    if (message.stopReason !== "stop") return unavailable("incomplete-assistant");
    if (!Array.isArray(message.content)) return unavailable("malformed-content");
    const text: string[] = [];
    for (const block of message.content) {
      if (!block || typeof block !== "object") return unavailable("malformed-content");
      if (block.type === "text" && typeof block.text === "string") text.push(block.text);
      else if (block.type !== "thinking" || typeof block.thinking !== "string") return unavailable("malformed-content");
    }
    return text.length ? { status: "available", text: text.join("\n") } : unavailable("missing-text");
  }
  return unavailable("missing-assistant");
}

export type CliTranscript = { state: "available"; path: string; bytes: number; sha256: string } | { state: "missing" | "copy-failed"; path?: never };
/** Canonical binding shared by transcript capture and result publication. */
export function canonicalResultSessionPath(sessionFile: string): string {
  if (typeof sessionFile !== "string" || !sessionFile || Buffer.byteLength(sessionFile) > 4096 || sessionFile.includes("\0") || !isAbsolute(sessionFile)) throw new Error("Invalid result session reference");
  const path = join(realpathSync(dirname(sessionFile)), basename(sessionFile));
  if (/[\x00-\x1f\x7f]/.test(path) || Buffer.byteLength(path) > 4096) throw new Error("Invalid result session reference");
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw new Error("Invalid result session reference");
  } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
  return path;
}
/** Copy into an attempt-specific path without replacing uncertain earlier captures. */
export function captureCliTranscript(sentinel: string, sessionFile: string, attemptId: string): CliTranscript {
  // Reject unsupported nonblocking capture rather than risk waiting on a FIFO
  // before fstat can validate either externally supplied file descriptor.
  if (typeof constants.O_NONBLOCK !== "number" || constants.O_NONBLOCK === 0) return { state: "copy-failed" };
  const readFlags = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0);
  let source: string;
  try {
    const fd = openSync(sentinel + ".transcript", readFlags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 4096) throw new Error("Invalid CLI capture pointer");
      const buffer = Buffer.alloc(4097); let n = 0, count: number;
      while (n < buffer.length && (count = readSync(fd, buffer, n, buffer.length - n, null)) > 0) n += count;
      if (n > 4096 || n !== st.size) throw new Error("Invalid CLI capture pointer length");
      source = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, n)).trim();
    } finally { closeSync(fd); }
  } catch (e: any) { return { state: e?.code === "ENOENT" ? "missing" : "copy-failed" }; }
  if (!source || !isAbsolute(source)) return { state: "missing" };
  try {
    const canonical = canonicalResultSessionPath(sessionFile), dir = dirname(canonical);
    const path = `${canonical}.cli-${createHash("sha256").update(attemptId).digest("hex")}.jsonl`;
    const temp = join(dir, `.pending-${randomBytes(16).toString("hex")}`);
    const input = openSync(source, readFlags);
    try {
      const before = fstatSync(input), limit = 16 * 1024 * 1024;
      if (!before.isFile() || before.size > limit) throw new Error("Invalid CLI capture");
      const output = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
      let bytes = 0; const digest = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
      try {
        for (;;) {
          const n = readSync(input, buffer, 0, buffer.length, null); if (!n) break;
          bytes += n; if (bytes > limit) throw new Error("CLI capture exceeds limit");
          digest.update(buffer.subarray(0, n));
          let offset = 0; while (offset < n) { const written = writeSync(output, buffer, offset, n - offset); if (!written) throw new Error("Short CLI capture write"); offset += written; }
        }
        const after = fstatSync(input);
        if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("CLI capture changed");
        fsyncSync(output);
      } finally { closeSync(output); }
      linkSync(temp, path);
      const directory = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
      try { fsyncSync(directory); unlinkSync(temp); fsyncSync(directory); } finally { closeSync(directory); }
      return { state: "available", path, bytes, sha256: digest.digest("hex") };
    } finally { closeSync(input); }
  } catch { return { state: "copy-failed" }; }
}

/** State for a launched (but not yet completed) subagent. */
export interface RunningSubagent {
  workspace?: import("./workspaces.ts").WorkspaceBinding;
  workspaceClaim?: WorkspaceClaim;
  structuredOutput?: import("./structured-output-contract.ts").StructuredContractMarker;
  /** Watcher stopped without safe cleanup; cached identity is retained, not liveness proof. */
  trackingState?: "retained-uncertain";
  retainedReason?: "watcher-cancelled" | "watcher-failed" | "cleanup-failed" | "session-shutdown";
  delegationReservation?: DelegationReservation;
  parentSessionId?: string;
  id: string;
  name: string;
  task: string;
  agent?: string;
  surface: string;
  startTime: number;
  sessionFile: string;
  /** Number of seeded session entries present before initial dispatch. */
  entryCountBefore?: number;
  launchScriptFile?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  cli?: string;
  sentinelFile?: string;
  statusState: SubagentStatusState;
  /** Suppress status-transition steers for interactive agents. */
  interactive: boolean;
  /** The surface program is the launch script, so its exit probe is valid. */
  onePhase?: boolean;
}

export interface WatcherDependencies {
  isCurrent?(): boolean;
  getExitProbe(): ExitProbe | null;
  pollForExit(surface: string, signal: AbortSignal, options: PollOptions): Promise<PollResult>;
  getModuleAbortSignal(): AbortSignal;
  observeRunningSubagent(running: RunningSubagent): void;
  deliverPendingQuestion(running: RunningSubagent): void;
  readScreen(surface: string, lines: number): string;
  copyClaudeSession(sentinelFile: string, sessionFile: string, attemptId: string): CliTranscript;
  closeSurface(surface: string): void;
  remove(id: string): unknown;
  release(id: string): void;
  captureBeforeRelease?(): void;
  finishDelegation?: typeof finishDelegation;
}

export async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
  deps: WatcherDependencies,
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;
  let cleanupStarted = false;
  let removedBySelf = false;
  let confirmedExit = false;
  let resultCode: number | undefined;
  let outcomeError: string | undefined;
  let captureAttempted = false;
  const capture = () => { if (!captureAttempted) { captureAttempted = true; deps.captureBeforeRelease?.(); } };
  const isCurrent = () => deps.isCurrent?.() !== false;
  const cleanup = () => {
    if (!isCurrent() || running.trackingState === "retained-uncertain") return;
    cleanupStarted = true;
    deps.closeSurface(surface);
    if (isCurrent()) { deps.remove(running.id); removedBySelf = true; }
  };

  try {
    const exitProbe = running.onePhase ? deps.getExitProbe() ?? undefined : undefined;
    const result = await deps.pollForExit(surface, AbortSignal.any([signal, deps.getModuleAbortSignal()]), {
      interval: 1000,
      sessionFile,
      sentinelFile: running.sentinelFile,
      // Only valid for one-phase surfaces: for a shell pane the pane process
      // never exits, so last_exit would mask the real completion signal.
      exitProbe,
      onTick() {
        if (!isCurrent() || running.trackingState === "retained-uncertain") return;
        deps.observeRunningSubagent(running);
        deps.deliverPendingQuestion(running);
      },
    });

    outcomeError = result.errorMessage;
    if (!isCurrent()) throw new Error("Watcher attempt superseded; ownership retained by current attempt");
    if (running.trackingState === "retained-uncertain" || signal.aborted) throw new Error("Watcher abandoned before completion");
    confirmedExit = !!running.onePhase && result.completionEvidence === "exit-probe" && Number.isSafeInteger(result.exitCode);
    if (confirmedExit) resultCode = result.exitCode;
    if (!running.cli && (running.onePhase || running.delegationReservation || running.workspaceClaim) && !confirmedExit) {
      throw new Error(`Subagent ${JSON.stringify(name)} process exit remains unconfirmed; pane, tracking and ownership retained. Inspect the retained attempt before resume or replacement; no automatic retry.`);
    }
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    // Structured attempt evidence must not be read after managed release can
    // admit another writer. A failed read is not replaced by a later one.
    if (running.structuredOutput !== undefined && running.entryCountBefore === undefined) throw new Error("Structured attempt start boundary unavailable");
    const structuredEntries = running.structuredOutput !== undefined
      ? getNewEntries(sessionFile, running.entryCountBefore!)
      : undefined;
    capture();
    // Screen sentinels, sidecars, cancellation and watcher failures do not
    // establish that the managed pane program exited.
    if (isCurrent() && running.trackingState !== "retained-uncertain" && running.delegationReservation && confirmedExit && !running.cli) await (deps.finishDelegation ?? finishDelegation)(running.delegationReservation);
    if (!isCurrent() || running.trackingState === "retained-uncertain" || signal.aborted) throw new Error("Watcher ownership changed during completion");

    if (running.cli === "claude") {
      // Claude Code result extraction
      let summary = "";

      if (running.sentinelFile) {
        try {
          summary = readFileSync(running.sentinelFile, "utf-8").trim();
        } catch {}
      }

      if (!summary) {
        summary = deps.readScreen(surface, 200)
          .replace(/__SUBAGENT_DONE_\d+__/, "")
          .trimEnd();
      }

      const output = summary || undefined;
      if (!summary) {
        summary = result.exitCode !== 0
          ? `Claude Code exited with code ${result.exitCode}`
          : "Claude Code exited without output";
      }

      // Copy Claude session transcript
      let transcript: CliTranscript = { state: "missing" };
      if (running.sentinelFile) {
        transcript = deps.copyClaudeSession(running.sentinelFile, sessionFile, running.id);
        if (transcript.state === "available") {
          try { unlinkSync(running.sentinelFile); } catch {}
          try { unlinkSync(running.sentinelFile + ".transcript"); } catch {}
        }
      }

      cleanup();

      return { name, task, summary, output, outputKind: output ? "cli-capture" : "missing", exitCode: result.exitCode, reportedExitCode: result.exitCode, elapsed, ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}), transcript, ...(transcript.state === "available" ? { claudeSessionId: basename(transcript.path) } : {}) };
    }

    // Pi subagent result extraction
    let summary: string;
    let output: string | undefined;
    let providerErrorFromSession = false;
    let assistantAborted = false;
    if (structuredEntries !== undefined || existsSync(sessionFile)) {
      const allEntries = structuredEntries ?? getNewEntries(sessionFile, running.entryCountBefore ?? 0);
      const evidence = extractAssistantEvidence(allEntries);
      output = evidence.output;
      providerErrorFromSession = evidence.providerError;
      assistantAborted = evidence.aborted ?? false;
      summary =
        findLastAssistantMessage(allEntries) ??
        (result.errorMessage
          ? `Subagent error: ${result.errorMessage}`
          : result.exitCode !== 0
            ? `Sub-agent exited with code ${result.exitCode}`
            : "Sub-agent exited without output");
    } else {
      summary = result.errorMessage
        ? `Subagent error: ${result.errorMessage}`
        : result.exitCode !== 0
          ? `Sub-agent exited with code ${result.exitCode}`
          : "Sub-agent exited without output";
    }

    const stats = existsSync(sessionFile) ? summarizeSessionStats(sessionFile) : null;
    const subagentSessionId = existsSync(sessionFile) ? getSessionId(sessionFile) : null;
    if (running.workspaceClaim && confirmedExit && !running.cli && isCurrent() && !signal.aborted && running.trackingState !== "retained-uncertain") releaseWorkspaceClaim(running.workspaceClaim);

    cleanup();

    return {
      name,
      task,
      summary,
      output,
      outputKind: output ? "assistant" : "missing",
      ...(assistantAborted ? { assistantAborted: true } : {}),
      sessionFile,
      ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
      exitCode: result.exitCode,
      reportedExitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : providerErrorFromSession ? { errorMessage: "Provider/agent error in session", providerErrorFromSession: true } : {}),
      ...(stats ? { stats } : {}),
    };
  } catch (err: any) {
    try { if (isCurrent()) capture(); } catch { /* Publication reports unavailable evidence. */ }
    if (running.trackingState !== "retained-uncertain") {
      running.trackingState = "retained-uncertain";
      running.retainedReason = cleanupStarted ? "cleanup-failed" : signal.aborted || deps.getModuleAbortSignal().aborted ? "watcher-cancelled" : "watcher-failed";
    }

    if (signal.aborted || deps.getModuleAbortSignal().aborted) {
      return {
        name,
        task,
        summary: "Subagent cancelled.",
        outputKind: "missing",
        exitCode: confirmedExit ? resultCode! : 1,
        ...(confirmedExit ? { reportedExitCode: resultCode } : {}),
        elapsed: Math.floor((Date.now() - startTime) / 1000),
        error: "cancelled",
        ...(outcomeError ? { errorMessage: outcomeError } : {}),
        sessionFile,
      };
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      outputKind: "missing",
      exitCode: confirmedExit ? resultCode! : 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: err?.message ?? String(err),
      ...(outcomeError ? { errorMessage: outcomeError } : {}),
      ...(confirmedExit ? { reportedExitCode: resultCode } : {}),
    };
  } finally {
    try { if (isCurrent() || removedBySelf) deps.release(running.id); } catch { console.error(`Subagent watcher resource release failed for attempt ${JSON.stringify(running.id)}; inspect retained state.`); }
  }
}
