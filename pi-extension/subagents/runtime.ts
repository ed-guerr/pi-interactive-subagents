import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { findLastAssistantMessage, getNewEntries, getSessionId, summarizeSessionStats, type SessionStats } from "./session.ts";
import type { ExitProbe, PollOptions, PollResult } from "./mux.ts";
import type { SubagentStatusState } from "./status.ts";
import type { SubagentActivityState } from "./activity.ts";

export interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  claudeSessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
}

/** State for a launched (but not yet completed) subagent. */
export interface RunningSubagent {
  parentSessionId?: string;
  id: string;
  name: string;
  task: string;
  agent?: string;
  surface: string;
  startTime: number;
  sessionFile: string;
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
  getExitProbe(): ExitProbe | null;
  pollForExit(surface: string, signal: AbortSignal, options: PollOptions): Promise<PollResult>;
  getModuleAbortSignal(): AbortSignal;
  observeRunningSubagent(running: RunningSubagent): void;
  deliverPendingQuestion(running: RunningSubagent): void;
  readScreen(surface: string, lines: number): string;
  copyClaudeSession(sentinelFile: string): string | null;
  closeSurface(surface: string): void;
  remove(id: string): unknown;
  release(id: string): void;
}

export async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
  deps: WatcherDependencies,
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;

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
        deps.observeRunningSubagent(running);
        deps.deliverPendingQuestion(running);
      },
    });

    const elapsed = Math.floor((Date.now() - startTime) / 1000);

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

      if (!summary) {
        summary = result.exitCode !== 0
          ? `Claude Code exited with code ${result.exitCode}`
          : "Claude Code exited without output";
      }

      // Copy Claude session transcript
      let sessionId: string | null = null;
      if (running.sentinelFile) {
        sessionId = deps.copyClaudeSession(running.sentinelFile);
        try { unlinkSync(running.sentinelFile); } catch {}
        try { unlinkSync(running.sentinelFile + ".transcript"); } catch {}
      }

      deps.closeSurface(surface);
      deps.remove(running.id);
      deps.release(running.id);

      return { name, task, summary, exitCode: result.exitCode, elapsed, ...(sessionId ? { claudeSessionId: sessionId } : {}) };
    }

    // Pi subagent result extraction
    let summary: string;
    if (existsSync(sessionFile)) {
      const allEntries = getNewEntries(sessionFile, 0);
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

    deps.closeSurface(surface);
    deps.remove(running.id);
    deps.release(running.id);

    return {
      name,
      task,
      summary,
      sessionFile,
      ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
      exitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(stats ? { stats } : {}),
    };
  } catch (err: any) {
    try {
      deps.closeSurface(surface);
    } catch {}
    deps.remove(running.id);
    deps.release(running.id);

    if (signal.aborted) {
      return {
        name,
        task,
        summary: "Subagent cancelled.",
        exitCode: 1,
        elapsed: Math.floor((Date.now() - startTime) / 1000),
        error: "cancelled",
        sessionFile,
      };
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: err?.message ?? String(err),
    };
  }
}
