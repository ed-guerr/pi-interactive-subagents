import type { RunningSubagent } from "./runtime.ts";

/** Owns the live records and names reserved by launches for one runtime. */
export function createLiveSubagentRuntime(deps: {
  send: (surface: string, command: string) => void;
  backendLabel: () => string | null | undefined;
}) {
  const watchers = new Map<string, Set<RunningSubagent>>();
  const superseded = new WeakSet<RunningSubagent>();
  class RunningMap extends Map<string, RunningSubagent> {
    override set(id: string, running: RunningSubagent) {
      for (const prior of watchers.get(id) ?? []) if (prior !== running) superseded.add(prior);
      return super.set(id, running);
    }
  }
  const runningSubagents = new RunningMap();
  const reservedNames = new Set<string>();

  function uniqueRunningName(base: string, registryNames?: Set<string>): string {
    const taken = new Set(Array.from(runningSubagents.values()).map((r) => r.name));
    for (const reserved of reservedNames) taken.add(reserved);
    if (registryNames) for (const n of registryNames) taken.add(n);
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base}-${n}`)) n++;
    return `${base}-${n}`;
  }

  function resolveRunningByName(name: string):
    | { running: RunningSubagent }
    | { error: string } {
    const requestedName = name.trim();
    if (!requestedName) {
      return { error: "Provide the exact display name of a running subagent." };
    }

    const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
    if (matches.length === 1) return { running: matches[0] };
    if (matches.length === 0) {
      const names = Array.from(runningSubagents.values()).map((r) => r.name);
      const hint = names.length
        ? ` Currently running: ${[...new Set(names)].join(", ")}.`
        : " No subagents are currently running.";
      return { error: `No running subagent named "${requestedName}".${hint}` };
    }

    const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
    return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
  }

  function assertControllable(running: RunningSubagent): void {
    if (running.trackingState === "retained-uncertain") throw new Error(`Subagent ${JSON.stringify(running.name)} watcher ended; process state unknown. Inspect and reconcile the retained attempt before control or resume; no automatic retry.`);
  }

  /** Cached records only: neither ownership nor a surface hint verifies a process. */
  function inspect(parentSessionId: string | undefined, name?: string) {
    if (name !== undefined && (typeof name !== "string" || !name.trim())) {
      throw new Error("Provide a non-blank exact subagent name.");
    }
    const requested = name?.trim();
    const owned = typeof parentSessionId === "string" && parentSessionId.length > 0
      ? Array.from(runningSubagents.values()).filter(r => r.parentSessionId === parentSessionId)
      : [];
    const matches = requested === undefined ? owned : owned.filter(r => r.name === requested);
    if (requested !== undefined && matches.length === 0) return { trackingState: "not-tracked", processState: "unknown" };
    if (requested !== undefined && matches.length > 1) return { trackingState: "ambiguous", processState: "unknown", total: matches.length };
    const records = matches.slice(0, 20).map(r => {
      const truncatedFields: string[] = [];
      const bounded = (field: string, value: string) => {
        const chars = Array.from(value);
        if (chars.length > 80) truncatedFields.push(field);
        return chars.slice(0, 80).join("");
      };
      const runner = r.cli === undefined || r.cli === "pi" ? "pi" : r.cli === "claude" ? "claude" : "unknown";
      const backendHint = r.surface.startsWith("block:") ? "rex" : /^%\d+$/.test(r.surface) ? "tmux" : "unknown";
      return {
        id: bounded("id", r.id), name: bounded("name", r.name), surface: bounded("surface", r.surface), runner, backendHint,
        trackingState: r.trackingState ?? "tracked", processState: r.trackingState ? "unknown" : "unverified",
        ...(r.trackingState ? { reason: r.retainedReason, action: "Inspect and reconcile the retained attempt; termination is not established." } : {}),
        cachedStatus: r.statusState?.currentKind ? bounded("cachedStatus", r.statusState.currentKind) : null,
        ...(r.workspace ? { workspace: { path: r.workspace.path, branch: r.workspace.branch, integrated: false, ...(r.workspaceClaim ? { name: r.workspaceClaim.name, access: r.workspaceClaim.access } : {}) } } : {}),
        truncatedFields,
        capabilities: {
          terminalSteering: backendHint === "unknown" ? "unknown" : "unconfirmed-injection",
          nativeInbox: runner === "pi" ? "unverified" : "not-enabled", stop: "not-implemented",
          resumeAfterExit: runner === "pi" ? "requires-retained-loadout" : "unsupported",
        },
      };
    });
    return { total: matches.length, omitted: matches.length - records.length, records };
  }

  /** Flatten newlines to avoid submitting multiple turns to the child's TUI. */
  function steerSubagent(
    running: RunningSubagent,
    message: string,
    send: (surface: string, command: string) => void = deps.send,
  ): { ok: true } | { error: string } {
    assertControllable(running);
    const flattened = message.replace(/\s*\n\s*/g, " ").trim();
    try {
      send(running.surface, flattened);
      return { ok: true };
    } catch (error: any) {
      return {
        error:
          `Failed to deliver message to subagent "${running.name}" via ${deps.backendLabel() ?? "mux"}: ` +
          `${error?.message ?? String(error)}`,
      };
    }
  }

  return {
    runningSubagents: runningSubagents as ReadonlyMap<string, RunningSubagent>,
    reservedNames: reservedNames as ReadonlySet<string>,
    register: (running: RunningSubagent) => { runningSubagents.set(running.id, running); },
    remove: (id: string) => runningSubagents.delete(id),
    assertControllable,
    trackWatcher: (running: RunningSubagent) => {
      const id = running.id;
      const entries = watchers.get(id) ?? new Set<RunningSubagent>();
      entries.add(running); watchers.set(id, entries);
      return {
        admit: (removedBySelf: boolean) => !superseded.has(running) && (runningSubagents.get(id) === running || (removedBySelf && !runningSubagents.has(id))),
        dispose: () => { entries.delete(running); if (!entries.size) watchers.delete(id); },
      };
    },
    clearRunning: () => runningSubagents.clear(),
    retainAll: () => { for (const running of runningSubagents.values()) { running.trackingState = "retained-uncertain"; running.retainedReason ??= "session-shutdown"; } },
    reserveName: (name: string) => { reservedNames.add(name); },
    releaseName: (name: string) => reservedNames.delete(name),
    uniqueRunningName,
    inspect,
    resolveRunningByName,
    steerSubagent,
  };
}
