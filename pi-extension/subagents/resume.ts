import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { assertUnmanagedResume, openDelegationTree, reserveResume, unwindDelegation } from "./delegation-limits.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { shellEscape } from "./mux.ts";
import { applySandboxToParts as applyLaunchSandboxToParts, buildSubagentEnvParts, statusAllowedByLoadout } from "./launch-policy.ts";
import { exitTail, type LaunchDependencies } from "./launch.ts";
import { countSessionEntryLines, writePrivateGuidance, type SubagentLoadout } from "./session.ts";
import { getSubagentActivityFile } from "./activity.ts";
import { createStatusState } from "./status.ts";
import { canonicalResultSessionPath, type RunningSubagent } from "./runtime.ts";
import { readStructuredContract, type StructuredContractMarker } from "./structured-output-contract.ts";
import { StructuredOutputValidator } from "./structured-output.ts";
import { refuseWorkspaceResume, validateWorkspaceSession, type WorkspaceBinding } from "./workspaces.ts";
import { acquireNamedWorkspace, readLifecycleSession, releaseWorkspaceClaim, type WorkspaceClaim } from "./workspace-lifecycle.ts";

/** Per-extension-instance coordination; not a cross-process ownership lease. */
export function createResumeSessionGuard() {
  const inflight = new Map<string, "preparing" | "uncertain">();
  async function run<T>(session: string, launch: (markBackendUncertain: () => void) => Promise<T>): Promise<T> {
    const canonical = canonicalResultSessionPath(session);
    if (inflight.has(canonical)) throw new Error("Session resume is busy or its previous launch outcome is uncertain; inspect before retrying");
    inflight.set(canonical, "preparing");
    try {
      const result = await launch(() => inflight.set(canonical, "uncertain"));
      inflight.delete(canonical);
      return result;
    } catch (cause) {
      if (inflight.get(canonical) === "preparing") inflight.delete(canonical);
      else throw new Error("Resume backend launch outcome is uncertain; session remains blocked in this process; inspect before retrying", { cause });
      throw cause;
    }
  }
  return { run };
}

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
  expectedStructuredOutput?: StructuredContractMarker;
  expectedWorkspace?: WorkspaceBinding;
}
export type ResumeLaunchDependencies = Pick<LaunchDependencies, "backend" | "waitForShell" | "register" | "subagentsDir"> & {
  configuration: Pick<LaunchDependencies["configuration"], "getArtifactDir" | "getToolExtensionPath">;
  markBackendUncertain?: () => void;
};

export async function resumeSubagent(
  { name, message, sessionFile: sessionPath, loadout: originalLoadout, id, startTime, expectedStructuredOutput, expectedWorkspace }: ResumeLaunchRequest,
  ctx: { cwd?: string; sessionManager: { getSessionId(): string; getSessionDir(): string; getSessionFile?(): string | null } },
  deps: ResumeLaunchDependencies,
): Promise<{ running: RunningSubagent; entryCountBefore: number }> {
  const workspace = originalLoadout.workspace;
  if (!workspace) { refuseWorkspaceResume(sessionPath); if (expectedWorkspace !== undefined) throw new Error("Managed workspace resume refused: missing original workspace marker"); }
  if (expectedWorkspace !== undefined && JSON.stringify(expectedWorkspace) !== JSON.stringify(workspace)) throw new Error("Managed workspace resume refused: registry identity mismatch");
  let retained: ReturnType<typeof readLifecycleSession> | undefined;
  if (workspace) {
    if (deps.backend.getMuxBackend() !== "rex") throw new Error("Managed workspace resume requires numeric exit-probe evidence (Rex); no workspace was acquired");
    validateWorkspaceSession({ version: 1, workspace, childSession: sessionPath });
    retained = readLifecycleSession(sessionPath, workspace, originalLoadout, deps.configuration.getToolExtensionPath);
    if (originalLoadout.cwd !== workspace.path) throw new Error("Managed workspace resume refused: original cwd mismatch");
  }
  const { autoExit, interactive } = resolveResumeLaunchBehavior();
  const sameMarker = (marker: unknown) => {
    if (expectedStructuredOutput === undefined) return marker === undefined;
    const m = marker as any, e = expectedStructuredOutput as any;
    return !!m && !!e && Object.keys(m).sort().join(",") === "digest,version" && Object.keys(e).sort().join(",") === "digest,version" && m.version === 1 && e.version === 1 && m.digest === e.digest && typeof e.digest === "string" && /^[a-f0-9]{64}$/.test(e.digest);
  };
  if (!sameMarker(originalLoadout.structuredOutput)) throw new Error("Structured output required marker mismatch");
  const descriptor = readStructuredContract(sessionPath, expectedStructuredOutput);
  if (descriptor) {
    const validator = new StructuredOutputValidator();
    try {
      const prepared = await validator.prepare(descriptor.schema);
      if (prepared.status !== "valid" || prepared.descriptor.digest !== descriptor.digest || prepared.descriptor.schema !== descriptor.schema) throw new Error("Retained structured schema cannot be prepared");
    } finally { await validator.dispose(); }
  }
  const parentSession = ctx.sessionManager.getSessionFile?.();
  if (!parentSession && process.env.PI_SUBAGENT_TREE_GRANT) throw new Error("Inherited delegation grant requires a persistent parent session");
  const tree = parentSession ? await openDelegationTree({ cwd: ctx.cwd!, sessionFile: parentSession, inherited: process.env.PI_SUBAGENT_TREE_GRANT, legacyChild: process.env.PI_SUBAGENT === "1" }) : null;
  const managed = tree ? await reserveResume(tree, sessionPath, randomBytes(16).toString("hex"), loadout => {
    if (!sameMarker(loadout.structuredOutput)) throw new Error("Authenticated structured output marker mismatch");
  }) : undefined;
  let phase: "preparing" | "backend-uncertain" = "preparing";
  let workspaceClaim: WorkspaceClaim | undefined;
  try {
  if (workspace && retained) {
    const acquired = acquireNamedWorkspace({ cwd: retained.cwd, name: retained.name, access: retained.access, attempt: randomBytes(16).toString("hex"), session: sessionPath });
    workspaceClaim = acquired.claim;
    if (JSON.stringify(acquired.workspace) !== JSON.stringify(workspace)) throw new Error("Managed workspace resume refused: retained identity mismatch");
  }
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
  if (!resumeOnePhase && !descriptor && !workspace) {
    phase = "backend-uncertain";
    deps.markBackendUncertain?.();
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
  const resumeMessage = message + (descriptor ? `\n\nYour final assistant response must be exactly one JSON value matching this JSON schema; do not use Markdown fences or extra text:\n${descriptor.schema}` : "");
  if (resumeMessage) {
    const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    resumeMsgFile = join(
      artifactDir,
      "subagent-resume",
      `${name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "") || "resume"}-${msgTimestamp}${descriptor ? `-${randomBytes(16).toString("hex")}` : ""}.md`,
    );
    if (descriptor) writePrivateGuidance(resumeMsgFile, resumeMessage);
    else { mkdirSync(dirname(resumeMsgFile), { recursive: true }); writeFileSync(resumeMsgFile, resumeMessage, "utf8"); }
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

  if (!resumeOnePhase && (descriptor || workspace)) {
    phase = "backend-uncertain";
    deps.markBackendUncertain?.();
    surface = deps.backend.createSurface(name);
    await deps.waitForShell();
  }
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
  deps.markBackendUncertain?.();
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
    agent: loadout.agent ?? undefined,
    task: message,
    surface: surface!,
    startTime,
    sessionFile: sessionPath,
    launchScriptFile,
    activityFile,
    delegationReservation: managed?.reservation,
    ...(workspace ? { workspace, workspaceClaim } : {}),
    ...(expectedStructuredOutput ? { structuredOutput: expectedStructuredOutput, entryCountBefore } : {}),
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
    if (workspaceClaim && phase === "preparing") {
      try { releaseWorkspaceClaim(workspaceClaim); }
      catch (releaseError) { throw new AggregateError([cause, releaseError], `Resume preparation failed and workspace ownership remains uncertain; inspect ${workspaceClaim.directory}`); }
    }
    if (managed && phase === "preparing") {
      try { await unwindDelegation(managed.reservation); }
      catch (unwindError) { throw new AggregateError([cause, unwindError], `Resume preparation failed and reservation recovery is uncertain for ${sessionPath}; inspect retained tree and grant`); }
    }
    throw cause;
  }
}
