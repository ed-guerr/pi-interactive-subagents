// compaction-watch — stall detector for long-running subagents.
//
// Counts `{"type":"compaction"}` entries appended to a running subagent's
// session file. Repeated compaction on a bounded local context is the most
// reliable stall signal observed in practice: a worker thrashing near its
// context window re-compacts every few minutes and loses its eliminated
// hypotheses, then re-investigates them for hours with no progress.
//
// Behavior (thresholds from config `compactionWatch`):
// - `warnAt` (default 6): recurring CHECKPOINT — steer the subagent to (re)
//   write its state-of-play to `.tmp/<name>/state.md` (hypothesis ledger +
//   evidence + next action), and to call `ask_question` if it has no new
//   evidence. Re-arms every additional `warnAt` compactions (6, 12, 18, …).
//   Rationale: measured on a real 8.6 h run, compaction ALONE cannot
//   separate a stall from a healthy phase (the productive phase compacted
//   faster than the 4 h stall — 5 vs 3 per 30 min). A recurring forcing
//   function is the right shape: cheap checkpoints for a healthy worker,
//   the intervention for a stalling one.
// - `ceilingAt` (default 20): one-shot parent wake with a ceiling notice
//   (steer, or kill + re-dispatch with the state file as handoff) plus a
//   stop directive to the subagent. The subagent is told to call
//   `ask_question`, so its parked question is the follow-up escalation.
//
// Invariants: read-only on the session file (never writes/truncates);
// incremental scanning (only newly appended bytes, with a carry tail so the
// marker can never be missed or double-counted at a read boundary); at most
// one event per observe tick, warn checkpoints re-arm, ceiling fires once
// per subagent id; a shrinking file (rotation) resets the count for that id;
// bounded per-tick reads (MAX_READ_BYTES); the entry map is released per
// subagent id (no unbounded growth).

import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";

/** The exact JSON marker of a compaction entry in a session JSONL file. */
export const COMPACTION_MARK = '"type":"compaction"';

/** Max bytes scanned per subagent per observe tick (the status tick is 1 s). */
const MAX_READ_BYTES = 1_048_576; // 1 MiB

export interface CompactionWatchConfig {
  enabled: boolean;
  warnAt: number;
  ceilingAt: number;
}

export const DEFAULT_COMPACTION_WATCH_CONFIG: CompactionWatchConfig = {
  enabled: true,
  warnAt: 6,
  ceilingAt: 20,
};

export type CompactionWatchEvent = "warn" | "ceiling" | null;

export interface CompactionObservation {
  count: number;
  event: CompactionWatchEvent;
}

interface WatchEntry {
  offset: number;
  count: number;
  /** Tail kept so a marker split across two reads is found exactly once. */
  carry: string;
  /** Next cumulative count at which a checkpoint warn fires (re-arms). */
  nextWarnAt: number;
  ceiled: boolean;
}

export function createCompactionWatcher(config: CompactionWatchConfig = DEFAULT_COMPACTION_WATCH_CONFIG) {
  const entries = new Map<string, WatchEntry>();

  function entryFor(id: string): WatchEntry {
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        offset: 0,
        count: 0,
        carry: "",
        nextWarnAt: config.warnAt,
        ceiled: false,
      };
      entries.set(id, entry);
    }
    return entry;
  }

  /**
   * Scan the bytes appended to `sessionFile` since the previous observe for
   * this `id` and report the cumulative compaction count plus (at most once
   * each) the warn/ceiling event. Returns null while the file is absent or
   * unreadable (launch race) — the next observe retries.
   */
  function observe(id: string, sessionFile: string): CompactionObservation | null {
    const entry = entryFor(id);
    let fd: number | null = null;
    try {
      if (!existsSync(sessionFile)) return null;
      fd = openSync(sessionFile, "r");
      const size = fstatSync(fd).size;
      if (size < entry.offset) {
        // Session file rotated/truncated — start fresh for this id.
        entry.offset = 0;
        entry.count = 0;
        entry.carry = "";
        entry.nextWarnAt = config.warnAt;
        entry.ceiled = false;
      }
      if (size > entry.offset) {
        const toRead = Math.min(size - entry.offset, MAX_READ_BYTES);
        const buf = Buffer.alloc(toRead);
        readSync(fd, buf, 0, toRead, entry.offset);
        entry.offset += toRead;
        const chunk = entry.carry + buf.toString("utf8");
        // The marker is pure ASCII (one byte per char in UTF-8), so it can
        // never be split by a buffer boundary inside `buf` — only across two
        // reads, which the carry tail (marker length minus one) resolves.
        // The carry can never itself contain the full marker, so no
        // double-count is possible.
        entry.carry = chunk.slice(-(COMPACTION_MARK.length - 1));
        let from = 0;
        let idx = chunk.indexOf(COMPACTION_MARK, from);
        while (idx !== -1) {
          entry.count += 1;
          from = idx + 1;
          idx = chunk.indexOf(COMPACTION_MARK, from);
        }
      }
    } catch {
      // The session file vanishing mid-read is not an error for the watcher.
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }

    let event: CompactionWatchEvent = null;
    // Once the ceiling has fired the child is in stop/escalate mode — no
    // further checkpoint steers (they would contradict the stop directive).
    if (config.enabled && !entry.ceiled) {
      if (entry.count >= config.ceilingAt) {
        entry.ceiled = true;
        event = "ceiling";
      } else if (entry.count >= entry.nextWarnAt) {
        entry.nextWarnAt += config.warnAt; // re-arm the next checkpoint
        event = "warn";
      }
    }
    return { count: entry.count, event };
  }

  /** Drop the tracking state for a finished subagent. */
  function release(id: string): void {
    entries.delete(id);
  }

  return { observe, release };
}

export type CompactionWatcher = ReturnType<typeof createCompactionWatcher>;

/**
 * Steer delivered to the subagent at each checkpoint (recurring — once per
 * `warnAt` compactions). First checkpoint: quick state-of-play. Repeats:
 * the no-new-evidence test that separates a healthy worker from a stall.
 */
export function formatCompactionWarnSteer(name: string, count: number, checkpoint: number): string {
  const stateFile = `.tmp/${name}/state.md`;
  if (checkpoint <= 1) {
    return (
      `Harness compaction-watch checkpoint: your session has compacted ${count} times. Quick state-of-play: ` +
      `append your current hypothesis ledger (ALIVE / ELIMINATED with evidence) and exact next action to ${stateFile}, ` +
      `then continue. If you are stuck — the same hypothesis has failed 2+ times, or your probe changes what it measures — ` +
      `call ask_question with the ledger instead of another probe.`
    );
  }
  return (
    `Harness compaction-watch checkpoint #${checkpoint}: ${count} compactions total. Update ${stateFile} ` +
    `(hypothesis ledger + exact next action). If you have NO new evidence since the last checkpoint, ` +
    `STOP and call ask_question with the ledger — do not re-iterate an eliminated hypothesis or re-run the same probe.`
  );
}

/** Notice line delivered to the parent session at the ceiling (once per run). */
export function formatCompactionCeilingLine(name: string, count: number): string {
  return `⚠ ${name} hit the compaction ceiling (${count}) — probable stall: steer it, or kill + re-dispatch fresh with its .tmp/${name}/state.md handoff`;
}

/** Steer delivered to the subagent at the ceiling (once per run). */
export function formatCompactionCeilingSteer(name: string, count: number): string {
  return (
    `Harness compaction-watch: compaction ceiling reached (${count}). STOP iterating: finalize .tmp/${name}/state.md ` +
    `(hypothesis ledger ALIVE/ELIMINATED with evidence, exact next action) and call ask_question with your ledger. ` +
    `No new probes until you receive direction.`
  );
}
