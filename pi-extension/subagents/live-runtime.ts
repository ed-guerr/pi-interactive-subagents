import type { RunningSubagent } from "./runtime.ts";

/** Owns the live records and names reserved by launches for one runtime. */
export function createLiveSubagentRuntime(deps: {
  send: (surface: string, command: string) => void;
  backendLabel: () => string | null | undefined;
}) {
  const runningSubagents = new Map<string, RunningSubagent>();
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

  /** Flatten newlines to avoid submitting multiple turns to the child's TUI. */
  function steerSubagent(
    running: RunningSubagent,
    message: string,
    send: (surface: string, command: string) => void = deps.send,
  ): { ok: true } | { error: string } {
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
    clearRunning: () => runningSubagents.clear(),
    reserveName: (name: string) => { reservedNames.add(name); },
    releaseName: (name: string) => reservedNames.delete(name),
    uniqueRunningName,
    resolveRunningByName,
    steerSubagent,
  };
}
