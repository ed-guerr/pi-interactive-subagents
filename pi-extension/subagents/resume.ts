import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { assertUnmanagedResume, openDelegationTree, reserveResume, unwindDelegation } from "./delegation-limits.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { shellEscape } from "./mux.ts";
import { applySandboxToParts as applyLaunchSandboxToParts, buildSubagentEnvParts, statusAllowedByLoadout } from "./launch-policy.ts";
import { exitTail, type LaunchDependencies } from "./launch.ts";
import { countSessionEntryLines, type SubagentLoadout } from "./session.ts";
import { getSubagentActivityFile } from "./activity.ts";
import { createStatusState } from "./status.ts";
import type { RunningSubagent } from "./runtime.ts";

// Resuming a finished session is always autonomous: the relaunched agent runs
// its follow-up task to completion and the harness delivers the result as a
// steer message (fire-and-forget). An interactive resume would park the pane
// waiting for the user, contradicting that result-delivery model.
export function resolveResumeLaunchBehavior(): { autoExit: boolean; interactive: boolean } {
  return { autoExit: true, interactive: false };
}

export interface ResumeLaunchRequest {
  name: string;
  message: string;
  sessionFile: string;
  loadout: SubagentLoadout;
  id: string;
  startTime: number;
}
export type ResumeLaunchDependencies = Pick<LaunchDependencies, "backend" | "waitForShell" | "register" | "subagentsDir"> & {
  configuration: Pick<LaunchDependencies["configuration"], "getArtifactDir" | "getToolExtensionPath">;
};

export async function resumeSubagent(
  { name, message, sessionFile: sessionPath, loadout: originalLoadout, id, startTime }: ResumeLaunchRequest,
  ctx: { cwd?: string; sessionManager: { getSessionId(): string; getSessionDir(): string; getSessionFile?(): string | null } },
  deps: ResumeLaunchDependencies,
): Promise<{ running: RunningSubagent; entryCountBefore: number }> {
  const { autoExit, interactive } = resolveResumeLaunchBehavior();
  const parentSession = ctx.sessionManager.getSessionFile?.();
  if (!parentSession && process.env.PI_SUBAGENT_TREE_GRANT) throw new Error("Inherited delegation grant requires a persistent parent session");
  const tree = parentSession ? await openDelegationTree({ cwd: ctx.cwd!, sessionFile: parentSession, inherited: process.env.PI_SUBAGENT_TREE_GRANT, legacyChild: process.env.PI_SUBAGENT === "1" }) : null;
  const managed = tree ? await reserveResume(tree, sessionPath, randomBytes(16).toString("hex")) : undefined;
  let phase: "preparing" | "backend-uncertain" = "preparing";
  try {
  if (!managed) assertUnmanagedResume(sessionPath, originalLoadout, ctx.cwd, !!parentSession || !ctx.sessionManager.getSessionFile);
  const loadout: SubagentLoadout = managed ? managed.loadout : originalLoadout;
  // Record entry count before resuming so we can extract new messages.
  // Count lines cheaply (no per-line JSON.parse) so resuming a large
  // transcript doesn't block the UI.
  const entryCountBefore = countSessionEntryLines(sessionPath);

  // One-phase resume: the resume command becomes the pane's own program
  // (no shell-ready delay, and the pane's exit code is the script's).
  // Two-phase (tmux / non-rex): split a shell pane, then type the
  // command in after the shell is ready.
  const resumeOnePhase = deps.backend.getMuxBackend() === "rex";
  let surface: string | undefined;
  if (!resumeOnePhase) {
    phase = "backend-uncertain";
    surface = deps.backend.createSurface(name);
    await deps.waitForShell();
  }

  // Build pi resume command
  const parts = ["pi", "--session", shellEscape(sessionPath)];

  // Load subagent-done extension so the agent can self-terminate if needed
  const subagentDonePath = join(deps.subagentsDir, "subagent-done.ts");
  parts.push("-e", shellEscape(subagentDonePath));

  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = deps.configuration.getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });

  // Replay the model, identity, and default-deny tool/extension sandbox.
  applyLaunchSandboxToParts(parts, loadout, { artifactDir, name }, deps.configuration.getToolExtensionPath);

  let resumeMsgFile: string | undefined;
  if (message) {
    const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    resumeMsgFile = join(
      artifactDir,
      "subagent-resume",
      `${name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "") || "resume"}-${msgTimestamp}.md`,
    );
    mkdirSync(dirname(resumeMsgFile), { recursive: true });
    writeFileSync(resumeMsgFile, message, "utf8");
    parts.push(shellEscape(`@${resumeMsgFile}`));
  }

  // Build env prefix — replay the snapshot's config dir + spawn whitelist
  // so the resumed process resolves the same agents/extensions and keeps
  // the same nested-spawn restriction it originally ran with
  // (single source of truth: buildSubagentEnvParts).
  const resumeAgentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
  const resumeEnvParts = buildSubagentEnvParts({
    statusAllowed: statusAllowedByLoadout(loadout.toolAllowlist),
    agentDir: resumeAgentDir,
    spawnable: loadout.spawnable,
    agent: loadout.agent,
    name,
    autoExit: !!autoExit,
    sessionFile: sessionPath,
    id,
    activityFile,
  });
  if (managed) resumeEnvParts.push(`PI_SUBAGENT_TREE_GRANT=${shellEscape(managed.grant)}`);
  const resumeEnvPrefix = resumeEnvParts.join(" ") + " ";

  // Resume in the subagent's original cwd so its tools (safe_bash, edits)
  // operate where they did before.
  const resumeCdPrefix = loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : "";

  const command = `${resumeCdPrefix}${resumeEnvPrefix}${parts.join(" ")}${exitTail(resumeOnePhase)}`;
  const launchScriptFile = join(
    artifactDir,
    "subagent-scripts",
    `${name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "resume"}-resume-${Date.now()}.sh`,
  );
  const resumePreamble = [
    `# Subagent resume script for ${name}`,
    `# Generated: ${new Date().toISOString()}`,
    `# Session: ${sessionPath}`,
    `# Surface: ${surface ?? "(rex block, assigned at spawn)"}`,
    ...(resumeMsgFile ? [`# Resume message file: ${resumeMsgFile}`] : []),
  ].join("\n");
  phase = "backend-uncertain";
  if (resumeOnePhase) {
    surface = deps.backend.spawnSurfaceOnePhase(name, command, {
      scriptPath: launchScriptFile,
      scriptPreamble: resumePreamble,
    });
  } else {
    deps.backend.sendLongCommand(surface!, command, {
      scriptPath: launchScriptFile,
      scriptPreamble: resumePreamble,
    });
  }

  // Register as a running subagent for widget tracking
  const running: RunningSubagent = {
    parentSessionId: sessionId,
    id,
    name,
    task: message,
    surface: surface!,
    startTime,
    sessionFile: sessionPath,
    launchScriptFile,
    activityFile,
    delegationReservation: managed?.reservation,
    interactive,
    onePhase: resumeOnePhase,
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };
  deps.register(running);
  return { running, entryCountBefore };
  } catch (cause) {
    if (managed && phase === "preparing") {
      try { await unwindDelegation(managed.reservation); }
      catch (unwindError) { throw new AggregateError([cause, unwindError], `Resume preparation failed and reservation recovery is uncertain for ${sessionPath}; inspect retained tree and grant`); }
    }
    throw cause;
  }
}
