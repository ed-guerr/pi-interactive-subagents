import { dirname, join } from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { openDelegationTree, reserveDelegation, bindDelegation, unwindDelegation } from "./delegation-limits.ts";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { shellEscape } from "./mux.ts";
import { buildSubagentToolAllowlist, applySandboxToParts as applyLaunchSandboxToParts, buildPiPromptArgs, buildSubagentEnvParts, statusAllowedByLoadout } from "./launch-policy.ts";
import { countSessionEntryLines, seedSubagentSessionFile, readSubagentLoadout, writeSubagentLoadout, writeRequiredSubagentLoadout, writePrivateGuidance, type SubagentLoadout } from "./session.ts";
import { persistStructuredContract, type StructuredContractMarker } from "./structured-output-contract.ts";
import { getSubagentActivityFile } from "./activity.ts";
import { createStatusState } from "./status.ts";
import type { RunningSubagent } from "./runtime.ts";
import { StructuredOutputValidator, type SchemaDescriptor } from "./structured-output.ts";
import { bindWorkspaceSession, bindWorkspaceReuseSession, validateWorkspaceSession, type WorkspaceBinding } from "./workspaces.ts";
import { acquireNamedWorkspace, assertReviewTools, bindLifecycleSession, createNamedWorkspace, releaseWorkspaceClaim, type WorkspaceClaim } from "./workspace-lifecycle.ts";

export interface LaunchRequest {
  agent: string;
  name: string;
  task: string;
  model?: string;
  cwd?: string;
  outputSchema?: string;
  workspace?: { mode: "new"; name?: string } | { mode: "reuse"; name: string; access?: "write" | "review" };
}

export interface LaunchContext {
  sessionManager: { getSessionFile(): string | null; getSessionId(): string; getSessionDir(): string };
  cwd: string;
}

export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

export interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  /**
   * If set (non-empty), this agent is granted the full subagent spawning
   * toolset and may only spawn the listed agents. Presence of this field —
   * not the `tools` list — is what grants spawning. Enforced in the child via
   * the PI_SUBAGENT_ALLOWED env var.
   */
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  cli?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

export function resolveEffectiveSessionMode(
  params: LaunchRequest,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  return agentDefs?.sessionMode ?? "standalone";
}

export function resolveLaunchBehavior(
  params: LaunchRequest,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` frontmatter field on the agent.
 *   2. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, researcher) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (worker) and stall pings are noise.
 */
export function resolveEffectiveInteractive(
  _params: LaunchRequest,
  agentDefs: AgentDefaults | null,
): boolean {
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !(agentDefs?.autoExit ?? false);
}

export function exitTail(onePhase: boolean): string {
  return onePhase
    ? "; code=$?; echo '__SUBAGENT_DONE_'$code'__'; exit $code"
    : "; echo '__SUBAGENT_DONE_'$?'__'";
}

export interface LaunchDependencies {
  configuration: {
    loadAgentDefaults: (name: string) => AgentDefaults | null;
    resolveSubagentPaths: (params: LaunchRequest, defs: AgentDefaults | null) => { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string };
    getArtifactDir: (sessionDir: string, sessionId: string) => string;
    getDefaultSessionDirFor: (cwd: string, agentDir: string) => string;
    getToolExtensionPath: (tool: string) => string | undefined;
  };
  backend: {
    getMuxBackend: () => "tmux" | "rex" | null;
    createSurface: (name: string) => string;
    sendLongCommand: (surface: string, command: string, options?: { scriptPath?: string; scriptPreamble?: string }) => void;
    spawnSurfaceOnePhase: (name: string, command: string, options?: { scriptPath?: string; scriptPreamble?: string }) => string;
  };
  waitForShell: () => Promise<void>;
  register: (running: RunningSubagent) => void;
  registerStructured?: (session: string, marker: StructuredContractMarker) => void;
  registerWorkspace?: (session: string, workspace: WorkspaceBinding, marker?: StructuredContractMarker) => void;
  subagentsDir: string;
}

// The caller owns this short-lived preflight validator.
export async function preflightStructuredOutput(input: unknown, cli: string | undefined, signal?: AbortSignal): Promise<SchemaDescriptor | undefined> {
  if (input === undefined) return undefined;
  if (typeof input !== "string") throw new Error("Structured output schema must be JSON text");
  if (cli && cli !== "pi") throw new Error("Structured output requires a native Pi runner");
  const validator = new StructuredOutputValidator();
  try {
    const preparation = await validator.prepare(input, { signal });
    if (preparation.status !== "valid") throw new Error(`Structured output schema preparation ${preparation.status}: ${preparation.reason}`);
    return preparation.descriptor;
  } finally {
    await validator.dispose();
  }
}

export function assertManagedTools(toolAllowlist: string | null, grantSpawning: boolean): void {
  if (toolAllowlist === null || grantSpawning || toolAllowlist.split(",").some(tool => tool.trim() === "subagent")) throw new Error("Managed workspace does not support unrestricted tools or nested spawning");
}

export function assertManagedRunner(cli: string | undefined, surface?: string): void {
  if (surface || (cli && cli !== "pi") || process.env.PI_SUBAGENT === "1") throw new Error("Managed workspace requires a native Pi child without a pre-created surface or nested spawning");
}

export async function launchSubagent(
  params: LaunchRequest,
  ctx: LaunchContext,
  options: { surface?: string; signal?: AbortSignal } | undefined,
  deps: LaunchDependencies,
): Promise<RunningSubagent> {
  const startTime = Date.now();
  const id = Math.random().toString(16).slice(2, 10);

  const agentDefs = params.agent ? deps.configuration.loadAgentDefaults(params.agent) : null;
  const structured = await preflightStructuredOutput(params.outputSchema, agentDefs?.cli, options?.signal);
  if (structured && !deps.registerStructured && !params.workspace) throw new Error("Structured output requires durable name registration before dispatch");
  if (params.workspace && !deps.registerWorkspace) throw new Error("Managed workspace requires durable name registration before dispatch");
  const effectiveModel = params.model ?? agentDefs?.model;
  const effectiveTools = agentDefs?.tools;
  const grantSpawning = !!(agentDefs?.subagentAgents && agentDefs.subagentAgents.length > 0);
  const toolAllowlist = buildSubagentToolAllowlist(effectiveTools, { grantSpawning });
  if (params.workspace) assertManagedTools(toolAllowlist, grantSpawning);
  const effectiveSkills = agentDefs?.skills;
  const effectiveThinking = agentDefs?.thinking;
  const effectiveInteractive = resolveEffectiveInteractive(params, agentDefs);

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = deps.configuration.getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

  const resolved = deps.configuration.resolveSubagentPaths(params, agentDefs);
  const { localAgentDir, effectiveAgentDir } = resolved;
  if (params.workspace !== undefined && (!params.workspace || (params.workspace.mode === "new" ? Object.keys(params.workspace).some(k => !["mode", "name"].includes(k)) || (params.workspace.name !== undefined && (typeof params.workspace.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(params.workspace.name))) : params.workspace.mode === "reuse" ? Object.keys(params.workspace).some(k => !["mode", "name", "access"].includes(k)) || typeof params.workspace.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(params.workspace.name) || (params.workspace.access !== undefined && !["write", "review"].includes(params.workspace.access)) : true))) throw new Error("Invalid workspace request or name");
  if (params.workspace?.mode === "reuse" && params.workspace.access === "review") assertReviewTools({ toolAllowlist }, deps.configuration.getToolExtensionPath);
  if (params.workspace) assertManagedRunner(agentDefs?.cli, options?.surface);
  if (params.workspace?.mode === "reuse" && deps.backend.getMuxBackend() !== "rex") throw new Error("Managed workspace reuse requires numeric exit-probe evidence (Rex); no workspace was acquired");
  let workspace: WorkspaceBinding | undefined;
  let workspaceClaim: WorkspaceClaim | undefined;
  try {
  const sessionDir = deps.configuration.getDefaultSessionDirFor(resolved.effectiveCwd ?? ctx.cwd, effectiveAgentDir);

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  if (params.workspace) mkdirSync(sessionDir, { recursive: true });
  const subagentSessionFile = join(params.workspace ? realpathSync(sessionDir) : sessionDir, `${timestamp}_${uuid}.jsonl`);
  const tree = await openDelegationTree({ cwd: ctx.cwd, sessionFile, inherited: process.env.PI_SUBAGENT_TREE_GRANT, legacyChild: process.env.PI_SUBAGENT === "1" });
  if (tree && options?.surface) throw new Error("Managed delegation cannot use a pre-created surface");
  if (tree && agentDefs?.cli === "claude") throw new Error("Managed delegation does not support external CLI runners");
  if (tree) mkdirSync(sessionDir, { recursive: true });
  const reservation = tree ? await reserveDelegation(tree, { childSession: subagentSessionFile, attempt: randomBytes(16).toString("hex"), depth: tree.depth + 1 }) : undefined;

  let phase: "preparing" | "backend-uncertain" = "preparing";
  try {
  if (params.workspace) {
    mkdirSync(sessionDir, { recursive: true });
    const attempt = randomBytes(16).toString("hex"), cwd = resolved.effectiveCwd ?? ctx.cwd;
    const allocated = params.workspace.mode === "new"
      ? await createNamedWorkspace({ cwd, parentSession: sessionFile, attempt, name: params.workspace.name, session: subagentSessionFile })
      : acquireNamedWorkspace({ cwd, name: params.workspace.name, access: params.workspace.access ?? "write", attempt, session: subagentSessionFile });
    workspace = allocated.workspace; workspaceClaim = allocated.claim;
  }
  const effectiveCwd = workspace?.path ?? resolved.effectiveCwd;
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  const launchBehavior = resolveLaunchBehavior(params, agentDefs);

  if (launchBehavior.seededSessionMode) {
    seedSubagentSessionFile({
      mode: launchBehavior.seededSessionMode,
      parentSessionFile: sessionFile,
      childSessionFile: subagentSessionFile,
      childCwd: targetCwdForSession,
    });
  } else if (workspace) {
    // Use the SDK's actual standalone header and identity before dispatch; Pi
    // opens this same file rather than creating an unpinned new session later.
    const header = SessionManager.create(targetCwdForSession, sessionDir).getHeader();
    if (!header) throw new Error("Managed workspace session header unavailable");
    writePrivateGuidance(subagentSessionFile, JSON.stringify(header) + "\n");
  }

  // Establish the strict boundary before allocating or dispatching a surface.
  const entryCountBefore = launchBehavior.seededSessionMode || workspace ? countSessionEntryLines(subagentSessionFile) : 0;

  // Use pre-created surface (parallel mode) or create a new one.
  //
  // tmux / pre-created surfaces: split a shell pane, then type the command
  // in after the shell-ready delay.
  //
  // rex one-phase: the launch script becomes the pane's own program
  // (`split --keep-open -- bash <script>`) — no shell to wait for, and the
  // pane's exit code becomes the script's exit code (read later via the
  // process.last_exit exit probe). Because the script embeds the surface id,
  // the block is created only after the command is built (surface stays
  // undefined until then).
  const surfacePreCreated = !!options?.surface;
  const onePhase = !surfacePreCreated && deps.backend.getMuxBackend() === "rex";
  let surface: string | undefined = options?.surface;
  if (!onePhase && !reservation && !structured && !workspace) {
    surface = surface ?? deps.backend.createSurface(params.name);
    if (!surfacePreCreated) {
      await deps.waitForShell();
    }
  }

  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });
  const { inheritsConversationContext } = launchBehavior;

  // Build the task message
  // Only full-context fork mode inherits prior conversation state.
  // Blank-session modes need the wrapper instructions and artifact-backed handoff.
  const modeHint = agentDefs?.autoExit
    ? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
    : "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
  const summaryInstruction = agentDefs?.autoExit
    ? "Your FINAL assistant message should summarize what you accomplished."
    : "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";
  // An agent with a non-empty subagent_agents list is granted the spawning
  // toolset and may only spawn the listed agents (enforced via PI_SUBAGENT_ALLOWED).
  const identity = agentDefs?.body ?? null;
  const systemPromptMode = agentDefs?.systemPromptMode;
  const identityInSystemPrompt = systemPromptMode && identity;
  const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
  // Subagent identity — the model can only see its prompt (the widget above
  // the editor and the PI_SUBAGENT_* env vars are invisible to it), so tell
  // it what it is and how its work gets back to the parent.
  const subagentIdentity =
    `You are subagent "${params.name}"${params.agent ? ` (agent: ${params.agent})` : ""}, ` +
    `a worker spawned by a parent orchestrator session and running in your own pane. ` +
    `When this session ends, your final message is reported back to the parent automatically — ` +
    `you do not need to send results anywhere.`;
  const structuredGuidance = structured ? `\n\nYour final assistant response must be exactly one JSON value matching this JSON schema; do not use Markdown fences or extra text:\n${structured.schema}` : "";
  const fullTask = (inheritsConversationContext
    ? params.task
    : `${roleBlock}\n\n${subagentIdentity}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`) + structuredGuidance;
  // ── Claude Code CLI path ──
  if (agentDefs?.cli === "claude") {
    const sentinelFile = `/tmp/pi-claude-${id}-done`;

    const pluginDir = join(deps.subagentsDir, "plugin");

    const cmdParts: string[] = [];
    cmdParts.push("PI_SUBAGENT_STATUS_ALLOWED=0");
    cmdParts.push(`PI_CLAUDE_SENTINEL=${shellEscape(sentinelFile)}`);
    cmdParts.push("claude");
    cmdParts.push("--dangerously-skip-permissions");

    if (existsSync(pluginDir)) {
      cmdParts.push("--plugin-dir", shellEscape(pluginDir));
    }

    if (effectiveModel) {
      cmdParts.push("--model", shellEscape(effectiveModel));
    }

    const sp = agentDefs.body;
    if (sp) {
      cmdParts.push("--append-system-prompt", shellEscape(sp));
    }

    // Always pass the task as the prompt — even for resumed sessions,
    // the caller's task is the follow-up instruction.
    cmdParts.push(shellEscape(params.task));

    const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";
    const command = `${cdPrefix}${cmdParts.join(" ")}${exitTail(onePhase)}`;

    const launchScriptName = `${(params.name || "subagent")
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "subagent"}-${id}.sh`;
    const launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);
    const claudePreamble = [
      `# Claude Code subagent launch script for ${params.name}`,
      `# Generated: ${new Date().toISOString()}`,
      `# Surface: ${surface ?? "(rex block, assigned at spawn)"}`,
    ].join("\n");
    if (onePhase) {
      surface = deps.backend.spawnSurfaceOnePhase(params.name, command, {
        scriptPath: launchScriptFile,
        scriptPreamble: claudePreamble,
      });
    } else {
      deps.backend.sendLongCommand(surface!, command, {
        scriptPath: launchScriptFile,
        scriptPreamble: claudePreamble,
      });
    }

    const running: RunningSubagent = {
      parentSessionId: sessionId,
      id,
      name: params.name,
      task: params.task,
      agent: params.agent,
      surface: surface!,
      startTime,
      sessionFile: subagentSessionFile,
      launchScriptFile,
      cli: "claude",
      sentinelFile,
      interactive: effectiveInteractive,
      onePhase,
      statusState: createStatusState({
        source: "claude",
        startTimeMs: startTime,
      }),
    };

    deps.register(running);
    return running;
  }

  // ── Pi CLI path ──

  // Build pi command
  const parts: string[] = ["pi"];
  parts.push("--session", shellEscape(subagentSessionFile));

  const subagentDonePath = join(deps.subagentsDir, "subagent-done.ts");
  parts.push("-e", shellEscape(subagentDonePath));

  // Resolve the config dir the child sees: a target-local .pi/agent/ wins,
  // else the propagated global dir. Captured once so the launch env and the
  // resume snapshot agree.
  const resolvedAgentDir =
    localAgentDir && existsSync(localAgentDir)
      ? localAgentDir
      : process.env.PI_CODING_AGENT_DIR ?? null;

  // Default-deny model: when an agent restricts its tools (or is granted the
  // spawning toolset), we disable global extension discovery and re-enable only
  // the extensions backing the whitelisted tools. Bare/fork spawns with no tool
  // restriction keep their full default toolset and all global extensions.

  // Snapshot the fully-resolved sandbox beside the session file so a later
  // `subagent_message({ name })` resume can replay the exact same
  // restriction instead of relaunching pi with all global extensions + tools.
  const loadout: SubagentLoadout = {
    agent: params.agent ?? null,
    toolAllowlist,
    model: effectiveModel ?? null,
    thinking: effectiveThinking ?? null,
    systemPromptMode: systemPromptMode ?? null,
    identity: identityInSystemPrompt ? identity : null,
    spawnable: agentDefs?.subagentAgents ?? null,
    autoExit: agentDefs?.autoExit ?? false,
    cwd: effectiveCwd ?? null,
    agentDir: resolvedAgentDir,
    ...(workspace ? { workspace } : {}),
  };
  if (structured || workspace) mkdirSync(sessionDir, { recursive: true });
  if (structured) loadout.structuredOutput = persistStructuredContract(subagentSessionFile, structured);
  if (workspace) {
    const bound = params.workspace?.mode === "reuse" ? bindWorkspaceReuseSession(workspace, subagentSessionFile) : bindWorkspaceSession(workspace, subagentSessionFile);
    if (!reservation) writeRequiredSubagentLoadout(subagentSessionFile, loadout);
    validateWorkspaceSession(bound);
  }
  let delegationGrant: string | undefined;
  if (reservation) {
    mkdirSync(sessionDir, { recursive: true });
    delegationGrant = await bindDelegation(reservation, loadout);
    if (!onePhase && !structured && !workspace) {
      phase = "backend-uncertain";
      surface = deps.backend.createSurface(params.name);
      await deps.waitForShell();
    }
  } else if (structured && !workspace) {
    writeRequiredSubagentLoadout(subagentSessionFile, loadout);
  } else if (!workspace) {
    writeSubagentLoadout(subagentSessionFile, loadout);
  }
  if (workspace) {
    const pinned = readSubagentLoadout(subagentSessionFile, true);
    if (!pinned) throw new Error("Managed workspace loadout unavailable");
    bindLifecycleSession(workspaceClaim!, workspace, pinned, deps.configuration.getToolExtensionPath);
    deps.registerWorkspace!(subagentSessionFile, workspace, loadout.structuredOutput);
  }
  const createTaskArg = (): string => {
    if (launchBehavior.taskDelivery === "direct") return fullTask;
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const safeName = params.name.toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
    const artifactPath = join(artifactDir, "context", `${safeName || "subagent"}-${timestamp}${structured ? `-${randomBytes(16).toString("hex")}` : ""}.md`);
    if (structured) writePrivateGuidance(artifactPath, fullTask);
    else { mkdirSync(dirname(artifactPath), { recursive: true }); writeFileSync(artifactPath, fullTask, "utf8"); }
    return `@${artifactPath}`;
  };
  const structuredTaskArg = structured ? createTaskArg() : undefined;
  const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";
  const launchScriptName = `${(params.name || "subagent")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "subagent"}-${id}.sh`;
  const launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);
  const prepareSandbox = () => applyLaunchSandboxToParts(parts, loadout, { artifactDir, name: params.name }, deps.configuration.getToolExtensionPath);
  const preparePrompt = () => {
    const taskArg = structuredTaskArg ?? createTaskArg();
    for (const promptArg of buildPiPromptArgs({ effectiveSkills, taskDelivery: launchBehavior.taskDelivery, taskArg })) {
      parts.push(shellEscape(promptArg));
    }
  };
  // Managed launches must complete all artifact writes and resource resolution
  // before a two-phase backend can allocate a surface.
  if (workspace) { prepareSandbox(); preparePrompt(); }
  if (structured) {
    if (!workspace) deps.registerStructured!(subagentSessionFile, loadout.structuredOutput!);
    if (!onePhase && !workspace) {
      phase = "backend-uncertain";
      surface = surface ?? deps.backend.createSurface(params.name);
      if (!surfacePreCreated) await deps.waitForShell();
    }
  }

  if (workspace && !onePhase) {
    phase = "backend-uncertain";
    surface = deps.backend.createSurface(params.name);
    await deps.waitForShell();
  }

  // Ordinary launches retain their existing sandbox preparation ordering.
  if (!workspace) prepareSandbox();

  // Build env prefix: subagent identity + config dir propagation + spawn
  // allowlist (single source of truth: buildSubagentEnvParts — launch and
  // resume must not drift).
  const envParts = buildSubagentEnvParts({
    statusAllowed: statusAllowedByLoadout(loadout.toolAllowlist),
    agentDir: resolvedAgentDir,
    spawnable: grantSpawning && agentDefs?.subagentAgents ? agentDefs.subagentAgents : null,
    agent: params.agent,
    name: params.name,
    autoExit: !!agentDefs?.autoExit,
    sessionFile: subagentSessionFile,
    id,
    activityFile,
    // One-phase rex: the script is the pane's program, whose $REX_BLOCK is the
    // new block itself — the child resolves its surface id at runtime.
    surface: onePhase ? '"$REX_BLOCK"' : shellEscape(surface!),
  });
  if (delegationGrant) envParts.push(`PI_SUBAGENT_TREE_GRANT=${shellEscape(delegationGrant)}`);
  const envPrefix = envParts.join(" ") + " ";

  // Pass task and skill prompts to the sub-agent.
  // Only full-context fork mode gets a direct task argument because it already
  // inherits the parent conversation. Blank-session modes use artifact-backed
  // handoff so the wrapper instructions arrive as the initial user message.
  if (!workspace) preparePrompt();

  const piCommand = cdPrefix + envPrefix + parts.join(" ");
  const command = `${piCommand}${exitTail(onePhase)}`;
  const piPreamble = [
    `# Subagent launch script for ${params.name}`,
    `# Generated: ${new Date().toISOString()}`,
    `# Session: ${subagentSessionFile}`,
    `# Surface: ${surface ?? "(rex block, assigned at spawn)"}`,
  ].join("\n");
  phase = "backend-uncertain";
  if (onePhase) {
    surface = deps.backend.spawnSurfaceOnePhase(params.name, command, {
      scriptPath: launchScriptFile,
      scriptPreamble: piPreamble,
    });
  } else {
    deps.backend.sendLongCommand(surface!, command, {
      scriptPath: launchScriptFile,
      scriptPreamble: piPreamble,
    });
  }

  const running: RunningSubagent = {
    parentSessionId: sessionId,
    id,
    name: params.name,
    task: params.task,
    agent: params.agent,
    surface: surface!,
    startTime,
    sessionFile: subagentSessionFile,
    launchScriptFile,
    activityFile,
    delegationReservation: reservation,
    ...(workspace ? { workspace, workspaceClaim } : {}),
    entryCountBefore,
    ...(loadout.structuredOutput ? { structuredOutput: loadout.structuredOutput } : {}),
    interactive: effectiveInteractive,
    onePhase,
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };

  deps.register(running);
  return running;
  } catch (cause) {
    if (workspaceClaim && phase === "preparing") {
      try { releaseWorkspaceClaim(workspaceClaim); }
      catch (releaseError) { throw new AggregateError([cause, releaseError], `Workspace preparation failed and ownership remains uncertain; inspect ${workspaceClaim.directory}`); }
    }
    if (reservation && phase === "preparing") {
      try { await unwindDelegation(reservation); }
      catch (unwindError) { throw new AggregateError([cause, unwindError], `Launch preparation failed and reservation recovery is uncertain for ${reservation.session}; inspect retained tree`); }
    }
    throw cause;
  }
  } catch (cause) {
    if (workspace) throw new Error(`Managed workspace retained at ${workspace.path} on branch ${workspace.branch}; inspect ${workspace.recordPath} before any retry or integration`, { cause });
    throw cause;
  }
}
