import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { keyHint } from "@mariozechner/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { StringEnum } from "@mariozechner/pi-ai";
import { assertLegacyQuestionReceiver, claimQuestionNotification, readQuestionSignal, readPendingNativeQuestion, NativeQuestionPendingError, type PendingNativeQuestion, sendNativeMessage, sendNativeAbortRequest, preflightNativeCheckpoint, sendNativeCheckpoint, readNativeCheckpoint, preflightNativeSubtreeStop, sendNativeSubtreeStop, readNativeSubtreeStop } from "./native-messaging.ts";
import { openExistingDelegationTree, fenceDelegationTree, checkpointTreeSnapshot, fenceSubtreeStop, subtreeStopSnapshot, subtreeStopOwnerView, bindSubtreeStopChild, dispatchSubtreeChildWork, SubtreeWorkFencedError } from "./delegation-limits.ts";
import { registerSubtreeOwner, recordSubtreePollExit } from "./tree-stop.ts";
import { randomUUID } from "node:crypto";
import { runHostCheck, inspectHostCheck, discoverHostChecks } from "./host-checks.ts";
import { workflowState, workflowPrompt } from "./workflow-info.ts";
import { assertReviewTools } from "./workspace-lifecycle.ts";
import { Box, Text, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readdirSync,
  readFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { SPAWNING_TOOLS, buildSubagentToolAllowlist, applySandboxToParts as applyLaunchSandboxToParts, buildPiPromptArgs, buildSubagentEnvParts } from "./launch-policy.ts";
export { buildSubagentEnvParts } from "./launch-policy.ts";
import { launchSubagent, preflightStructuredOutput, resolveEffectiveSessionMode, resolveLaunchBehavior, resolveEffectiveInteractive, assertManagedTools, assertManagedRunner, type AgentDefaults, type SubagentSessionMode, type LaunchDependencies } from "./launch.ts";
import { createResumeSessionGuard, resumeSubagent, resolveResumeLaunchBehavior } from "./resume.ts";
import { refuseWorkspaceResume, inspectWorkspaceSource } from "./workspaces.ts";
import { createLiveSubagentRuntime } from "./live-runtime.ts";
import { captureStructuredResultSnapshot, createStructuredResultPublicationOwner, PublicationSupersededError, publishWatchedResult } from "./results.ts";
import { canonicalResultSessionPath, captureCliTranscript, watchSubagent as watchRuntimeSubagent, type RunningSubagent, type SubagentResult, type WatcherDependencies } from "./runtime.ts";
import {
  isMuxAvailable,
  muxSetupHint,
  getMuxBackend,
  createSurface,
  sendCommand,
  sendLongCommand,
  spawnSurfaceOnePhase,
  getExitProbe,
  pollForExit,
  closeSurface,
  readScreen,
} from "./mux.ts";

import {
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  registerName,
  registerRequiredName,
  resolveNameInRegistry,
  type SessionStats,
  type SubagentLoadout,
} from "./session.ts";
import {
  createCompactionWatcher,
  formatCompactionCeilingLine,
  formatCompactionCeilingSteer,
  formatCompactionWarnSteer,
} from "./compaction-watch.ts";
import {
  type StatusSnapshot,
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
} from "./status.ts";
import {
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";

/** Absolute path to `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

// Survive /reload: clear timers and abort poll loops from the previous module load.
// /reload re-imports this file, giving fresh module-level state, but closures from
// the old module keep running. See https://github.com/HazAT/pi-interactive-subagents/issues/5
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");
const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

{
  const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
  if (prevInterval) {
    clearInterval(prevInterval);
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  const prevStatusInterval = (globalThis as any)[STATUS_INTERVAL_KEY];
  if (prevStatusInterval) {
    clearInterval(prevStatusInterval);
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
  }
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort();
  (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}

function getModuleAbortSignal(): AbortSignal {
  return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

const SubagentParams = Type.Object({
  agent: Type.String({
    description:
      "Which agent to spawn (e.g. 'worker', 'scout', 'researcher'). This loads the agent's " +
      "fixed profile — its model, tool loadout, and system prompt. Must be one of the available agents.",
  }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  name: Type.Optional(
    Type.String({
      description:
        "Optional cosmetic label for the subagent's pane and widget row. Defaults to the agent name. " +
        "Has no effect on which agent runs — use `agent` for that.",
    }),
  ),
  outputSchema: Type.Optional(Type.String({ description: "Draft 7 JSON schema document as JSON text for the final response" })),
  workspace: Type.Optional(Type.Union([
    Type.Object({ mode: Type.Literal("new"), name: Type.Optional(Type.String()) }, { additionalProperties: false }),
    Type.Object({ mode: Type.Literal("reuse"), name: Type.String(), access: Type.Optional(StringEnum(["write", "review"] as const)) }, { additionalProperties: false }),
  ], { description: "Create or reuse a retained managed Git worktree; never automatically integrated" })),
  model: Type.Optional(Type.String({ description: "Model override (overrides agent default)" })),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
});

type AgentSource = "package" | "global" | "project";

interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/** Built-in tools pi provides natively — no extension needs to be loaded. */
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

// ── Runtime tool-extension registration ─────────────────────────────────────
// `getToolExtensionPath` otherwise only knows a closed set of tool names. Other
// pi extensions that bundle a tool for subagents (e.g. a project-local
// extension exposing a bespoke tool) register its name → extension-file path
// here at load/session_start time so a child process can be launched with
// `--no-extensions` + an explicit `-e <path>` for it. Mirrors the legacy
// `subagents` extension's `registerToolExtension` hook.
const EXTRA_TOOL_EXTENSIONS = new Map<string, string>();

/** Register (or re-register) a custom tool's backing extension file. */
export function registerToolExtension(name: string, extensionPath: string): void {
  if (BUILTIN_TOOLS.has(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a built-in pi tool`);
  }
  if ((SPAWNING_TOOLS as readonly string[]).includes(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a spawning tool`);
  }
  const existing = EXTRA_TOOL_EXTENSIONS.get(name);
  if (existing === extensionPath) return; // idempotent / reload-safe
  if (existing !== undefined) {
    throw new Error(
      `Tool extension already registered for "${name}": ${existing} (refusing to overwrite with ${extensionPath})`,
    );
  }
  EXTRA_TOOL_EXTENSIONS.set(name, extensionPath);
}

// Expose registration on a process-global so project-local extensions loaded
// via jiti (separate module instances) can reach this shared map. Set at module
// load so it's available before any `session_start` listener runs.
(globalThis as any).__pi_interactive_subagents = {
  registerToolExtension,
};

/**
 * Map a custom (non-built-in) tool name to the pi-extension file that
 * registers it. Used to build the child's `--extension` whitelist after
 * `--no-extensions` disables global discovery. Returns undefined for built-in
 * tools and for unknown names (which simply won't be granted).
 */
function getToolExtensionPath(tool: string): string | undefined {
  if (BUILTIN_TOOLS.has(tool)) return undefined;
  // The four spawning tools are registered by THIS extension.
  if ((SPAWNING_TOOLS as readonly string[]).includes(tool)) {
    return fileURLToPath(import.meta.url);
  }
  const extBase = join(getAgentConfigDir(), "extensions");
  const map: Record<string, string> = {
    web_search: join(extBase, "web-search", "index.ts"),
    web_fetch: join(extBase, "web-fetch", "index.ts"),
    video_extract: join(extBase, "video-extract", "index.ts"),
    youtube_search: join(extBase, "youtube-search", "index.ts"),
    google_image_search: join(extBase, "google-image-search", "index.ts"),
    safe_bash: join(SUBAGENTS_DIR, "tools", "safe-bash.ts"),
  };
  // Prefer the built-in path, but fall back to a runtime-registered extension
  // when that path no longer exists on disk (e.g. a built-in tool extension
  // was disabled/removed but a project-local extension re-registered it).
  const builtin = map[tool];
  if (builtin && existsSync(builtin)) return builtin;
  return EXTRA_TOOL_EXTENSIONS.get(tool);
}

/**
 * When this process was spawned as a restricted subagent, the parent pins the
 * set of agents it may itself spawn via PI_SUBAGENT_ALLOWED. `null` means no
 * restriction (top-level session, or an unrestricted child).
 */
const SUBAGENT_ALLOWLIST: Set<string> | null = (() => {
  const raw = process.env.PI_SUBAGENT_ALLOWED;
  if (!raw) return null;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
})();

function getBundledAgentsDir(): string {
  return join(SUBAGENTS_DIR, "../../agents");
}

function getFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  return value != null ? value === "true" : undefined;
}

/** Parse a comma-separated frontmatter value into a trimmed list (or undefined). */
function parseCommaList(value: string | undefined): string[] | undefined {
  if (value == null) return undefined;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  if (value === "standalone" || value === "lineage-only" || value === "fork") {
    return value;
  }
  return undefined;
}

function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const systemPromptMode = getFrontmatterValue(frontmatter, "system-prompt");

  return {
    name: getFrontmatterValue(frontmatter, "name") ?? fallbackName,
    description: getFrontmatterValue(frontmatter, "description"),
    model: getFrontmatterValue(frontmatter, "model"),
    tools: getFrontmatterValue(frontmatter, "tools"),
    systemPromptMode:
      systemPromptMode === "replace"
        ? "replace"
        : systemPromptMode === "append"
          ? "append"
          : undefined,
    skills: getFrontmatterValue(frontmatter, "skill") ?? getFrontmatterValue(frontmatter, "skills"),
    thinking: getFrontmatterValue(frontmatter, "thinking"),
    subagentAgents: parseCommaList(getFrontmatterValue(frontmatter, "subagent_agents")),
    autoExit: parseOptionalBoolean(getFrontmatterValue(frontmatter, "auto-exit")),
    interactive: parseOptionalBoolean(getFrontmatterValue(frontmatter, "interactive")),
    sessionMode: parseSessionMode(getFrontmatterValue(frontmatter, "session-mode")),
    cwd: getFrontmatterValue(frontmatter, "cwd"),
    cli: getFrontmatterValue(frontmatter, "cli"),
    body: body || undefined,
    disableModelInvocation:
      getFrontmatterValue(frontmatter, "disable-model-invocation")?.toLowerCase() === "true",
  };
}

function discoverAgentDefinitions(): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition>();
  const dirs: Array<{ path: string; source: AgentSource }> = [
    { path: getBundledAgentsDir(), source: "package" },
    { path: join(getAgentConfigDir(), "agents"), source: "global" },
    { path: join(process.cwd(), ".pi", "agents"), source: "project" },
  ];

  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      const parsed = parseAgentDefinition(
        readFileSync(join(dir, file), "utf8"),
        file.replace(/\.md$/, ""),
      );
      if (!parsed) continue;
      agents.set(parsed.name, { ...parsed, source });
    }
  }

  // When this process is itself a restricted subagent, only expose the agents
  // it is permitted to spawn (PI_SUBAGENT_ALLOWED). Top-level sessions see all.
  const all = [...agents.values()];
  return SUBAGENT_ALLOWLIST ? all.filter((a) => SUBAGENT_ALLOWLIST.has(a.name)) : all;
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function loadAgentDefaults(agentName: string): AgentDefaults | null {
  const configDir = getAgentConfigDir();
  const paths = [
    join(process.cwd(), ".pi", "agents", `${agentName}.md`),
    join(configDir, "agents", `${agentName}.md`),
    join(getBundledAgentsDir(), `${agentName}.md`),
  ];

  for (const p of paths) {
    if (!existsSync(p)) continue;
    const parsed = parseAgentDefinition(readFileSync(p, "utf8"), agentName);
    if (parsed) return parsed;
  }

  return null;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/** Compact token count: 850, 3.2k, 45k. */
function formatTokens(n: number): string {
  return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/**
 * Known context-window sizes by model id substring, used for the context-usage
 * gauge. Unknown models fall back to a window-less "Nk ctx" label.
 */
function contextWindowFor(model: string | null | undefined): number | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-4.1") || m.includes("gpt-4o")) return 128_000;
  if (m.includes("gemini")) return 1_000_000;
  return undefined;
}

/** Context-usage gauge: "18.0%/200k" when window known, else "37k ctx". */
function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
  if (!contextWindow) return `${formatTokens(tokens)} ctx`;
  const pct = (tokens / contextWindow) * 100;
  const maxStr =
    contextWindow >= 1_000_000
      ? `${(contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round(contextWindow / 1000)}k`;
  return `${pct.toFixed(1)}%/${maxStr}`;
}

/**
 * Build the dim usage line for a completed subagent, mirroring the format of
 * the in-process subagents extension: "↑in ↓out R… W… $cost · ctx".
 * `theme.fg` is applied by the caller; this returns plain segments joined.
 */
function formatUsageSegments(stats: SessionStats): string[] {
  const segs: string[] = [];
  if (stats.inputTokens) segs.push(`↑${formatTokens(stats.inputTokens)}`);
  if (stats.outputTokens) segs.push(`↓${formatTokens(stats.outputTokens)}`);
  if (stats.cacheReadTokens) segs.push(`R${formatTokens(stats.cacheReadTokens)}`);
  if (stats.cacheWriteTokens) segs.push(`W${formatTokens(stats.cacheWriteTokens)}`);
  if (stats.cost) segs.push(`$${stats.cost.toFixed(3)}`);
  return segs;
}

/** ANSI colors for widget status icons (raw, since the widget bypasses theme). */
const ICON_GREEN = "\x1b[38;2;126;186;103m";
const ICON_YELLOW = "\x1b[38;2;214;181;94m";
const ICON_RED = "\x1b[38;2;224;108;117m";
const ICON_DIM = "\x1b[38;2;128;128;128m";

/** Map a live status kind to a colored single-char icon for the widget. */
function widgetIcon(kind: StatusSnapshot["kind"]): string {
  switch (kind) {
    case "active":
    case "running":
      return `${ICON_YELLOW}⟳${RST}`;
    case "stalled":
      return `${ICON_RED}⟳${RST}`;
    case "waiting":
    case "starting":
    default:
      return `${ICON_DIM}○${RST}`;
  }
}

/**
 * Wait long enough for a freshly created pane to finish shell startup.
 *
 * Some environments do extra shell-init work before the prompt is ready
 * (for example direnv/devenv), so the delay is configurable for users who hit
 * dropped commands. Keep the historical default at 500ms.
 */
function getShellReadyDelayMs(): number {
  const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require tmux or Rex. ${muxSetupHint()}`,
      },
    ],
    details: { error: "mux not available" },
  };
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

const statusConfig = loadStatusConfig();
// Stall detector: counts compaction entries appended to each running
// subagent's session file (the status tick below drives `observe`). Warn
// steers the child to write its state-of-play and escalate; ceiling wakes
// the parent with a steer-or-kill notice.
const compactionWatcher = createCompactionWatcher(statusConfig.compactionWatch);

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "running") return ` running ${snapshot.elapsedText} `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
}

function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage"
  >,
  name: string,
  options?: { omitFollowUpRef?: boolean },
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  //
  // Wording matters: this text is steered into the orchestrator as an
  // instruction. An imperative "Follow up with … message: \"…\"" is treated
  // literally by smaller/local models, which then resume the finished
  // subagent with the placeholder "…" — re-running it to the same exit, with
  // this hint re-appended: an infinite resume loop. So the hint is
  // conditional, and the placeholder is an obvious non-literal slot.
  //
  // Resume results (options.omitFollowUpRef) get no ref at all: the
  // orchestrator just used subagent_message, so re-offering it is redundant
  // and is exactly the loop trigger.
  const sessionRef = options?.omitFollowUpRef
    ? ""
    : `\n\nIf you need to follow up on this subagent, resume it with: subagent_message({ name: "${name}", message: "<your follow-up>" })`;

  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_message.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/**
 * True when a message carries no actual instruction: empty, or only
 * placeholder glyphs (ellipsis in any common form, dots, dashes). These are
 * rejected in subagent_message — resuming a finished subagent with one
 * re-runs it with no task and ends it again, which is how literal
 * instruction-following models loop the resume flow forever.
 */
function isPlaceholderMessage(message: string | undefined | null): boolean {
  const m = (message ?? "").trim();
  if (!m) return true;
  return /^[.…·•~-]+$/.test(m);
}

/**
 * Result from running a single subagent.
 */
/** All currently running subagents, keyed by id. */
const liveRuntime = createLiveSubagentRuntime({ send: sendCommand, backendLabel: getMuxBackend });
const { runningSubagents, reservedNames, uniqueRunningName, resolveRunningByName, steerSubagent } = liveRuntime;

// When this extension is loaded inside a subagent that itself spawns children
// (e.g. a worker delegating to scout/researcher), `subagent-done.ts` runs in the
// same process and needs to know whether this session still has children in
// flight — so it can suppress auto-exit and keep the session open until they all
// report back. Expose a live count through a process-global symbol that both
// modules share. (subagent-done.ts reads it; if absent it assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
(globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => runningSubagents.size;

// ── Widget management ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;
/** Latest ExtensionAPI, used to deliver ask_question notifications from the watcher. */
let latestPi: ExtensionAPI | null = null;
// UI-only, process-local identity: replacement attempts never inherit dismissal.
// The runtime map, ownership, inspection and child-count guard are untouched.
const dismissedWidgetAttempts = new WeakSet<RunningSubagent>();
function isWidgetDismissed(agent: RunningSubagent): boolean {
  return agent.trackingState === "retained-uncertain" && dismissedWidgetAttempts.has(agent);
}

/** Interval timer for widget re-renders. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;

function formatElapsedMMSS(startTime: number): string {
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ACCENT = "\x1b[38;2;77;163;255m";
const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${ACCENT}│${RST}${truncRight}${" ".repeat(rightPad)}${ACCENT}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${ACCENT}│${RST}${truncLeft}${" ".repeat(pad)}${right}${ACCENT}│${RST}`;
}

/**
 * Build the bordered top line: ╭─ Title ──── info ─╮
 * All chars are accounted for within `width`.
 */
function borderTop(title: string, info: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╭${RST}`;

  // ╭─ Title ───...─── info ─╮
  // overhead: ╭─ (2) + space around title (2) + space around info (2) + ─╮ (2) = but we simplify
  const inner = Math.max(0, width - 2); // inside ╭ and ╮
  const titlePart = `─ ${title} `;
  const infoPart = ` ${info} ─`;
  const fillLen = Math.max(0, inner - titlePart.length - infoPart.length);
  const fill = "─".repeat(fillLen);
  const content = `${titlePart}${fill}${infoPart}`.slice(0, inner).padEnd(inner, "─");
  return `${ACCENT}╭${content}╮${RST}`;
}

/**
 * Build the bordered bottom line: ╰──────────────────╯
 */
function borderBottom(width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╰${RST}`;

  const inner = Math.max(0, width - 2);
  return `${ACCENT}╰${"─".repeat(inner)}╯${RST}`;
}

function renderSubagentWidgetLines(agents: RunningSubagent[], width: number): string[] {
  const visible = agents.filter(agent => !isWidgetDismissed(agent));
  if (visible.length === 0) return [];
  const dismissed = agents.length - visible.length;
  const uncertain = visible.filter(agent => agent.trackingState === "retained-uncertain").length;
  const title = "Subagents";
  const info = `${visible.length - uncertain} active · ${uncertain} uncertain${dismissed ? ` · ${dismissed} dismissed unresolved` : ""}`;

  const lines: string[] = [borderTop(title, info, width)];

  for (const agent of visible) {
    const elapsed = formatElapsedMMSS(agent.startTime);
    const agentTag = agent.agent ? ` (${agent.agent})` : "";
    if (agent.trackingState === "retained-uncertain") {
      lines.push(borderLine(` ? ${agent.name}${agentTag} `, " uncertain — inspect; process unknown ", width));
      continue;
    }
    const snapshot = classifyStatus(agent.statusState, Date.now());
    const icon = widgetIcon(snapshot.kind);
    const left = ` ${icon} ${elapsed}  ${agent.name}${agentTag} `;
    const right = statusConfig.enabled
      ? formatWidgetRightLabel(snapshot)
      : agent.cli === "claude"
        ? " running… "
        : " starting… ";

    lines.push(borderLine(left, right, width));
  }

  lines.push(borderBottom(width));
  return lines;
}

function stopIdleAutomation() {
  if ([...runningSubagents.values()].some(r => r.trackingState !== "retained-uncertain")) return;
  if (widgetInterval) { clearInterval(widgetInterval); widgetInterval = null; (globalThis as any)[WIDGET_INTERVAL_KEY] = null; }
  if (statusInterval) { clearInterval(statusInterval); statusInterval = null; (globalThis as any)[STATUS_INTERVAL_KEY] = null; }
}

function updateWidget() {
  stopIdleAutomation();
  if (!latestCtx?.hasUI) return;

  if ([...runningSubagents.values()].every(isWidgetDismissed)) {
    latestCtx.ui.setWidget("subagent-status", undefined);
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    return;
  }

  latestCtx.ui.setWidget(
    "subagent-status",
    (_tui: any, _theme: any) => {
      return {
        invalidate() {},
        render(width: number) {
          return renderSubagentWidgetLines(Array.from(runningSubagents.values()), width);
        },
      };
    },
    { placement: "aboveEditor" },
  );
}

function applySandboxToParts(
  parts: string[],
  loadout: SubagentLoadout,
  opts: { artifactDir: string; name: string },
): void {
  applyLaunchSandboxToParts(parts, loadout, opts, getToolExtensionPath);
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  if (running.cli === "claude") return;

  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

function pendingQuestionResult(name: string, question: PendingNativeQuestion) {
  const reply = `subagent_message({ name: ${JSON.stringify(name)}, message: "<your answer>", questionId: ${JSON.stringify(question.questionId)} })`;
  const error = `Subagent ${JSON.stringify(name)} is awaiting a correlated answer. Ordinary guidance and terminal input cannot answer it. Reply with ${reply}. The questionId selects native delivery; do not retry an uncertain prior reply.`;
  return { isError: true, content: [{ type: "text" as const, text: error }], details: { error, code: "question-pending", name, ...question } };
}

function rejectPiTerminalMessage(running: RunningSubagent) {
  let pending: PendingNativeQuestion | undefined;
  try { pending = readPendingNativeQuestion(running.sessionFile, running.id); }
  catch (cause) { throw new Error(`Cannot validate pending question for ${JSON.stringify(running.name)}. Pi children require native delivery; no terminal input sent. Inspect retained receiver records.`, { cause }); }
  if (pending) return pendingQuestionResult(running.name, pending);
  throw new Error("Pi children require native delivery; terminal injection is unsupported. Omit delivery or use delivery: native. No terminal input sent.");
}

async function messageNativeSubagent(running: RunningSubagent, params: { message: string; questionId?: string; delivery?: "native" | "terminal" }, signal?: AbortSignal) {
  liveRuntime.assertControllable(running);
  if (params.delivery === "terminal") return rejectPiTerminalMessage(running);
  if (isPlaceholderMessage(params.message)) {
    const message = params.message?.trim();
    const error = message
      ? `That message is a placeholder ("${message}") with no actual content. Send a real instruction, question, or task to the subagent.`
      : "`message` is required to steer a running subagent.";
    return { content: [{ type: "text" as const, text: error }], details: { error } };
  }
  try {
    const receipt = await sendNativeMessage({ sessionFile: running.sessionFile, attempt: running.id, message: params.message, questionId: params.questionId, signal });
    return { content: [{ type: "text" as const, text: `Native message ${receipt.id}: runtime-observed (not proof of understanding or transcript persistence).` }], details: { ...receipt, name: running.name } };
  } catch (cause) {
    if (cause instanceof NativeQuestionPendingError && cause.question) return pendingQuestionResult(running.name, cause.question);
    const reason = cause instanceof Error ? cause.message : "unknown error";
    throw new Error(`Native delivery to "${running.name}" failed or is uncertain: ${reason}. No terminal fallback or automatic retry.`, { cause });
  }
}

function handleSubagentSteer(
  params: { name?: string; message?: string },
  send: (surface: string, command: string) => void = sendCommand,
) {
  const message = params.message?.trim();
  if (!message) {
    const err = "`message` is required to steer a running subagent.";
    return { content: [{ type: "text" as const, text: err }], details: { error: err } };
  }
  if (isPlaceholderMessage(message)) {
    const err =
      `That message is a placeholder (\"${message}\") with no actual content. ` +
      `Send a real instruction, question, or task to the subagent.`;
    return { content: [{ type: "text" as const, text: err }], details: { error: err } };
  }

  const resolved = resolveRunningByName(params.name ?? "");
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  liveRuntime.assertControllable(running);
  if (running.cli === undefined || running.cli === "pi") return rejectPiTerminalMessage(running);
  const now = Date.now();
  observeRunningSubagent(running, now);

  const steer = steerSubagent(running, message, send);
  if ("error" in steer) {
    return {
      content: [{ type: "text" as const, text: steer.error }],
      details: { error: steer.error, id: running.id, name: running.name },
    };
  }

  running.statusState = forceStatusAfterInterrupt(running.statusState, now);
  updateWidget();

  return {
    content: [{
      type: "text" as const,
      text:
        `Terminal input injected into subagent "${running.name}"; receipt unconfirmed. ` +
        `This does not prove runtime observation, a correlated answer, or completion.`,
    }],
    details: { id: running.id, name: running.name, status: "steered" },
  };
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (!statusConfig.enabled || statusInterval) return;

  statusInterval = setInterval(() => {
    if (![...runningSubagents.values()].some(r => r.trackingState !== "retained-uncertain")) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const now = Date.now();
    let shouldRefreshWidget = false;

    for (const running of runningSubagents.values()) {
      if (running.trackingState === "retained-uncertain") continue;
      observeRunningSubagent(running, now);
      const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
      if (nextState.currentKind !== running.statusState.currentKind) {
        shouldRefreshWidget = true;
      }
      running.statusState = nextState;

      // Interactive subagents (long-running, user-driven) intentionally don't
      // wake the parent session on stalled/recovered transitions — the user is
      // working in the subagent's pane, and a steer message here would burn an
      // orchestrator turn on a no-op "still waiting" ping. Widget still updates.
      if (transition && !running.interactive) {
        transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
      }

      // Compaction watchdog (non-interactive only — same rationale as above).
      // Compaction alone cannot separate a stall from a healthy phase (a real
      // 8.6 h run compacted FASTER in its productive phase), so the warn is a
      // RECURRING state-of-play checkpoint (every warnAt compactions) and the
      // ceiling is the one-shot parent wake (steer, or kill + re-dispatch).
      if (!running.interactive) {
        const watchdogSteer = (message: string) => {
          const send = () => steerSubagent(running, message);
          if (!running.delegationReservation) { send(); return; }
          void dispatchSubtreeChildWork(running.delegationReservation, () => runningSubagents.get(running.id) === running, send).catch((cause) => {
            if (!(cause instanceof SubtreeWorkFencedError)) console.error(`Managed watchdog steer for ${running.name} could not be dispatched; inspect retained delegation state`, cause);
          });
        };
        const watch = compactionWatcher.observe(running.id, running.sessionFile);
        if (watch?.event === "warn") {
          const checkpoint = Math.ceil(watch.count / statusConfig.compactionWatch.warnAt);
          watchdogSteer(formatCompactionWarnSteer(running.name, watch.count, checkpoint));
        } else if (watch?.event === "ceiling") {
          transitionLines.push(formatCompactionCeilingLine(running.name, watch.count));
          watchdogSteer(formatCompactionCeilingSteer(running.name, watch.count));
        }
      }
    }

    if (shouldRefreshWidget) updateWidget();

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
      pi.sendMessage(
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, statusConfig.lineLimit),
          display: true,
          details: { lines: capped.visibleLines, overflow: capped.overflow },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

export const __test__ = {
  borderLine,
  getShellReadyDelayMs,
  renderSubagentWidgetLines,
  loadAgentDefaults,
  discoverAgentDefinitions,
  resolveEffectiveSessionMode,
  resolveLaunchBehavior,
  resolveEffectiveInteractive,
  buildSubagentToolAllowlist,
  buildSubagentEnvParts,
  applySandboxToParts,
  buildPiPromptArgs,
  formatWidgetRightLabel,
  observeRunningSubagent,
  getToolExtensionPath,
  resolveRunningByName,
  uniqueRunningName,
  reservedNames,
  steerSubagent,
  handleSubagentSteer,
  resolveResultPresentation,
  resolveResumeLaunchBehavior,
  runningSubagents,
  deliverPendingQuestion,
  formatElapsed,
  formatTokens,
  formatContextUsage,
  contextWindowFor,
  formatUsageSegments,
  widgetIcon,
};

function startWidgetRefresh() {
  if (widgetInterval) return;
  updateWidget(); // immediate first render
  widgetInterval = setInterval(() => {
    updateWidget();
  }, 1000);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

const launchDependencies: LaunchDependencies = {
  configuration: { loadAgentDefaults, resolveSubagentPaths, getArtifactDir, getDefaultSessionDirFor, getToolExtensionPath },
  backend: { getMuxBackend, createSurface, sendLongCommand, spawnSurfaceOnePhase },
  waitForShell: () => new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs())),
  register: liveRuntime.register,
  subagentsDir: SUBAGENTS_DIR,
};

/**
 * Watch a launched subagent until it exits. Polls for completion, extracts
 * the summary from the session file, cleans up the surface,
 * and removes the entry from runningSubagents.
 */
const copyClaudeSession = captureCliTranscript;

/**
 * Detect an `ask_question` signal from a still-running subagent and notify the
 * orchestrator without ending the subagent. Each subagent has its own
 * `${sessionFile}.ask` file and its own watcher, so parallel questions from
 * multiple subagents are delivered independently. Correlated signals and their
 * one-shot notification intents are retained; legacy signals are removed.
 */
const questionSignals = new Map<string, string>();
const questionDiagnostics = new Set<string>();
function deliverPendingQuestion(running: RunningSubagent): void {
  const askFile = `${running.sessionFile}.ask`;
  if (!latestPi) return; // No notification intent until a sender actually exists.
  let payload: any; let raw: string; let signalRead = false;
  try {
    raw = readQuestionSignal(running.sessionFile);
    signalRead = true;
    if (questionSignals.get(running.id) === raw) return;
    payload = JSON.parse(raw);
    if (payload?.version === 2) {
      payload = claimQuestionNotification(running.sessionFile, running.id, running.name, running.agent);
      questionSignals.set(running.id, raw);
      if (!payload) return;
    } else {
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).some(k => !["name", "agent", "question", "legacy"].includes(k)) || typeof payload.name !== "string" || typeof payload.agent !== "string" || typeof payload.question !== "string" || !payload.question.trim() || (payload.legacy !== undefined && payload.legacy !== true)) throw new Error("invalid legacy question signal");
      assertLegacyQuestionReceiver(running.sessionFile, running.id);
      unlinkSync(askFile);
    }
  } catch (error: any) {
    if (!signalRead && error?.code === "ENOENT") return;
    if (!questionDiagnostics.has(running.id)) {
      questionDiagnostics.add(running.id);
      console.error(`Question notification for ${running.name} could not be validated or published; retained for inspection, do not retry uncertain delivery`);
    }
    return;
  }

  const name = running.name;
  const sessionId = existsSync(running.sessionFile) ? getSessionId(running.sessionFile) : null;
  const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
  const replyHint = payload.version === 2
    ? `\n\nReply with subagent_message({ name: ${JSON.stringify(name)}, message: "<your reply>", questionId: ${JSON.stringify(payload.questionId)} }). The questionId selects native delivery. Ordinary guidance does not answer this question.`
    : `\n\nLegacy question: this Pi child requires terminal-answer semantics, unsupported by the native-only messaging tool. Use compatible parent/child versions; do not assume ordinary guidance answers this question.`;

  try { latestPi.sendMessage(
    {
      customType: "subagent_question",
      content: `Sub-agent "${name}" asks (${formatElapsed(elapsed)}):\n\n${payload.question}${replyHint}`,
      display: true,
      details: {
        name,
        agent: running.agent,
        question: payload.question,
        ...(payload.version === 2 ? { questionId: payload.questionId, attempt: payload.attempt, incarnation: payload.incarnation } : { legacy: true }),
        ...(sessionId ? { sessionId } : {}),
      },
    },
    { triggerTurn: true, deliverAs: "steer" },
  ); } catch {
    if (!questionDiagnostics.has(running.id)) {
      questionDiagnostics.add(running.id);
      console.error(`Question notification for ${running.name} failed or is uncertain; inspect retained evidence, do not retry automatically`);
    }
  }
}

const watcherDependencies: WatcherDependencies = {
  getExitProbe, pollForExit, getModuleAbortSignal, observeRunningSubagent,
  deliverPendingQuestion, readScreen, copyClaudeSession, closeSurface,
  remove: (id) => { questionSignals.delete(id); questionDiagnostics.delete(id); return liveRuntime.remove(id); },
  release: (id: string) => compactionWatcher.release(id),
};

function watchSubagent(running: RunningSubagent, signal: AbortSignal, captureBeforeRelease?: () => void, onOwnedRemoval?: () => void): Promise<SubagentResult> {
  const isCurrent = () => runningSubagents.get(running.id) === running;
  return watchRuntimeSubagent(running, signal, { ...watcherDependencies, captureBeforeRelease, pollForExit: recordSubtreePollExit(watcherDependencies.pollForExit, running, signal, isCurrent), isCurrent, remove: id => { if (isCurrent() && watcherDependencies.remove(id)) onOwnedRemoval?.(); }, release: id => { if (isCurrent() || !runningSubagents.has(id)) watcherDependencies.release(id); } });
}

export default function subagentsExtension(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT !== "1") pi.on("before_agent_start", (event, ctx) => {
    const systemPrompt = workflowPrompt(event.systemPrompt, ctx as any);
    return systemPrompt === undefined ? undefined : { systemPrompt };
  });
  const newResultOwner = () => createStructuredResultPublicationOwner({
    send: message => pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" }),
    diagnose: operation => console.error(`Subagent ${operation}; validator cleanup may be uncertain.`),
  });
  let resultOwner = newResultOwner();
  const activeChecks = new Set<Promise<unknown>>();
  let closeSubtreeOwner: (() => void) | undefined;
  const resumeGuard = createResumeSessionGuard();
  function watchAndPublish(running: RunningSubagent, signal: AbortSignal, options: { resumed: boolean; entryCountBefore?: number; sessionId?: string }) {
    const owner = resultOwner;
    const ownership = liveRuntime.trackWatcher(running);
    let removedBySelf = false;
    let captured: ReturnType<typeof captureStructuredResultSnapshot> | undefined;
    const capture = () => {
      if (running.structuredOutput !== undefined && !captured) captured = captureStructuredResultSnapshot(running, options.resumed ? options.entryCountBefore : running.entryCountBefore);
    };
    const reportPublicationError = (error: any) => {
      // Never print exception text or emit a contradictory fallback after uncertainty.
      const code = error?.code ?? error?.cause?.code;
      const safeCode = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : "";
      const ref = running.sessionFile.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 4096);
      const attempt = running.id.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 1024);
      console.error(`Subagent result publication or notification failed${safeCode} for attempt ${JSON.stringify(attempt)}; inspect ${JSON.stringify(ref + ".results")}. Delivery may be uncertain.`);
    };
    const deliver = (result: SubagentResult) => {
      if (!ownership.admit(removedBySelf)) { ownership.dispose(); return; }
      try {
        stopIdleAutomation();
        try { updateWidget(); } catch { console.error("Subagent widget refresh failed."); }
        if (running.structuredOutput !== undefined) {
          void owner.publish(running, result, { ...options, entryCountBefore: undefined, snapshot: captured, ownership: { identity: running, admit: () => ownership.admit(removedBySelf) } }).then(
            () => ownership.dispose(),
            error => { ownership.dispose(); if (!(error instanceof PublicationSupersededError)) reportPublicationError(error); },
          );
        } else {
          try { publishWatchedResult(running, result, options, message => pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" })); }
          finally { ownership.dispose(); }
        }
      } catch (error: any) { ownership.dispose(); reportPublicationError(error); }
    };
    void watchSubagent(running, signal, capture, () => { removedBySelf = true; }).then(deliver, () => deliver({
      name: running.name, task: running.task, summary: "Watcher failed.",
      outputKind: "missing", error: "watcher failed", exitCode: 1,
      elapsed: Math.floor((Date.now() - running.startTime) / 1000), sessionFile: running.sessionFile,
    }));
  }
  latestPi = pi;
  // Capture the UI context for widget updates
  pi.on("session_start", async (_event, ctx) => {
    closeSubtreeOwner?.(); closeSubtreeOwner = undefined;
    const ownerSessionFile = ctx.sessionManager?.getSessionFile?.(), ownerSessionId = ctx.sessionManager?.getSessionId?.();
    if (pi.events && ownerSessionFile && ownerSessionId) {
      closeSubtreeOwner = registerSubtreeOwner(pi.events, async (command, ownerSignal) => {
        const current = () => !ownerSignal.aborted && (command.current?.() ?? true) && command.sessionFile === ownerSessionFile && command.attempt === process.env.PI_SUBAGENT_ID && ctx.sessionManager.getSessionFile() === ownerSessionFile;
        if (!current()) throw new Error("Subtree owner session changed");
        const tree = await openExistingDelegationTree({ sessionFile: ownerSessionFile, inherited: process.env.PI_SUBAGENT_TREE_GRANT });
        const view = await subtreeStopOwnerView(tree, command.requestId);
        for (const participant of view.direct) {
          if (!current()) throw new Error("Subtree owner closed; delivery may be uncertain");
          if (!view.activeDescendants.includes(participant.attempt)) continue;
          const matches = [...runningSubagents.values()].filter(r => r.parentSessionId === ownerSessionId && r.sessionFile === participant.session && r.delegationReservation?.attempt === participant.attempt);
          if (matches.length !== 1) throw new Error("Subtree direct child unavailable; retained uncertainty");
          const child = matches[0], reservation = child.delegationReservation!;
          liveRuntime.assertControllable(child);
          if (child.cli && child.cli !== "pi" || reservation.tree.directory !== tree.directory || reservation.tree.parentSession !== tree.parentSession || reservation.tree.parentAttempt !== tree.parentAttempt) throw new Error("Subtree direct child unsupported or stale");
          const { incarnation } = preflightNativeSubtreeStop(child.sessionFile, child.id);
          await bindSubtreeStopChild(tree, command.requestId, { reservationAttempt: participant.attempt, runtimeAttempt: child.id, incarnation }, () => {
            try { liveRuntime.assertControllable(child); return current() && runningSubagents.get(child.id) === child && child.delegationReservation === reservation; } catch { return false; }
          });
          liveRuntime.assertControllable(child);
          if (!current() || runningSubagents.get(child.id) !== child || child.delegationReservation !== reservation) throw new Error("Subtree child changed or owner closed after binding");
          await sendNativeSubtreeStop({ sessionFile: child.sessionFile, attempt: child.id, incarnation, id: command.requestId, rootSession: tree.rootSession, reservationAttempt: participant.attempt }, ownerSignal, 10000);
        }
      });
    }
    const previousOwner = resultOwner;
    resultOwner = newResultOwner();
    const closingOwner = previousOwner.close();
    latestCtx = ctx;
    // pi runs multiple sessions in one process. A prior session's shutdown
    // aborts the shared module poll-abort controller; install a fresh one so
    // subagents spawned in this session aren't watched against a dead signal.
    // See https://github.com/HazAT/pi-interactive-subagents/issues/5
    const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (!prevAbort || prevAbort.signal.aborted) {
      (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
    }
    await closingOwner;
  });

  // Clean up on session shutdown
  pi.on("session_shutdown", async (_event, _ctx) => {
    closeSubtreeOwner?.(); closeSubtreeOwner = undefined;
    const closingOwner = resultOwner.close();
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = null;
      (globalThis as any)[STATUS_INTERVAL_KEY] = null;
    }
    liveRuntime.retainAll();
    const moduleAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (moduleAbort) moduleAbort.abort();
    for (const [_id, agent] of runningSubagents) {
      agent.abortController?.abort();
    }
    await Promise.allSettled([...activeChecks]);
    await closingOwner;
  });

  // The spawning tools are always registered here. Whether a child process can
  // actually see/use them is governed by the parent's `--tools` allowlist and
  // by which extensions are loaded into the child (default-deny --no-extensions
  // + explicit -e). See launchSubagent().

  if (process.env.PI_SUBAGENT !== "1" || process.env.PI_SUBAGENT_STATUS_ALLOWED === "1") pi.registerTool({
    name: "subagent_status",
    label: "Subagent Status",
    description: "Inspect cached children of this session on demand. This does not verify process liveness or authorize termination; completion is delivered automatically, so do not poll.",
    parameters: Type.Object({ name: Type.Optional(Type.String({ description: "Exact display name" })) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const details = liveRuntime.inspect(ctx.sessionManager.getSessionId(), params.name);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  if (process.env.PI_SUBAGENT !== "1") pi.registerTool({
    name: "subagent_workspace_info",
    label: "Managed workspace discovery",
    description: "Read-only discovery of trusted project opt-in, resolved managed roles and configured checks. No workspace or check is created or run.",
    parameters: Type.Object({ cwd: Type.Optional(Type.String({ description: "Selected source root; must match this trusted session root" })) }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const details: any = { eligibility: "unavailable", optIn: "unavailable", readiness: "blocked", blockers: [], checks: { status: "unavailable" }, roles: [] };
      try {
        const state = workflowState(ctx as any, params.cwd ?? ctx.cwd);
        details.optIn = state.status;
        if (state.status === "absent") { details.eligibility = "disabled"; details.blockers.push("Workflow opt-in absent; create .pi/subagent-workflow.json and trust this project to enable it"); return { content: [{ type: "text", text: JSON.stringify(details) }], details }; }
        const root = state.root!;
        if (realpathSync(process.cwd()) !== root) throw new Error("Resolved agent profiles require the process and trusted session root to match; reopen at the source root");
        details.root = root;
        details.eligibility = details.optIn === "enabled" ? "project-opted-in" : "disabled";
        try { details.checks = { status: "available", definitions: discoverHostChecks(root) }; }
        catch (error: any) { details.checks = { status: "unavailable", reason: error?.code === "ENOENT" ? "Missing .pi/subagent-checks.json; configure trusted checks" : error instanceof SyntaxError ? "Malformed .pi/subagent-checks.json; fix JSON" : `Cannot read or validate trusted checks: ${error?.code || error?.message || "unavailable"}` }; }
        details.roles = discoverAgentDefinitions().map(({ name }) => {
          try {
            const profile = loadAgentDefaults(name);
            if (!profile) throw new Error("No resolved profile for this launch name");
            const grant = !!profile.subagentAgents?.length;
            const tools = buildSubagentToolAllowlist(profile.tools, { grantSpawning: grant });
            assertManagedTools(tools, grant);
            assertManagedRunner(profile.cli);
            let review: string = "compatible";
            try { assertReviewTools({ toolAllowlist: tools }, getToolExtensionPath); } catch (error: any) { review = error.message; }
            // A managed write claim permits ownership; it does not imply the
            // resolved child can edit files. Do not infer that from bash alone.
            const implementation = tools!.split(",").some(tool => ["write", "edit"].includes(tool.trim())) ? "compatible" : "Requires native write or edit tool; bash-only and read-only profiles are not implementation-capable";
            return { name, write: "compatible", implementation, review };
          } catch (error: any) { return { name, write: error?.message || "profile unavailable", implementation: "incompatible", review: "incompatible" }; }
        });
        if (state.status !== "enabled") details.blockers.push("Workflow opt-in is disabled");
        try { inspectWorkspaceSource(root); } catch (error: any) { details.blockers.push(`Repository prerequisite: ${error?.message || "unavailable"}`); }
        if (!ctx.sessionManager?.getSessionFile()) details.blockers.push("Start a persistent parent session before delegating");
        const backend = getMuxBackend(); details.backend = backend;
        if (backend !== "rex") details.blockers.push("Rex backend is required for retained-workspace review; open this parent in a supported Rex session");
        if (details.checks.status !== "available" || !Object.keys(details.checks.definitions).length) details.blockers.push("Configure at least one trusted host check in .pi/subagent-checks.json");
        if (!details.roles.some((r: any) => r.implementation === "compatible")) details.blockers.push("No compatible managed implementer role with native edit or write; configure a restricted native nonspawning profile");
        if (!details.roles.some((r: any) => r.review === "compatible")) details.blockers.push("No compatible read-only reviewer role; configure a restricted native nonspawning profile");
        details.readiness = details.blockers.length ? "blocked" : "ready";
      } catch (error: any) { details.blocker = error?.message || "Workflow discovery unavailable; inspect project trust and configuration"; details.blockers.push(details.blocker); }
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  if (process.env.PI_SUBAGENT !== "1") pi.registerTool({
    name: "subagent_check",
    label: "Host check",
    description: "Explicitly run a trusted configured host check in a retained named workspace. This records a historical execution, not current freshness or integration.",
    parameters: Type.Object({ workspace: Type.String(), check: Type.String(), cwd: Type.Optional(Type.String()) }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const checkSignal = signal ? AbortSignal.any([signal, getModuleAbortSignal()]) : getModuleAbortSignal();
        const work = runHostCheck({ ctx: ctx as any, ...params, signal: checkSignal });
        activeChecks.add(work);
        let details: Awaited<typeof work>;
        try { details = await work; } finally { activeChecks.delete(work); }
        return { content: [{ type: "text", text: `Workspace ${details.workspace} (${details.branch}), check ${details.check}: ${details.outcome}. Check attempt: ${details.attempt}; Record: ${details.recordPath}; log: ${details.logPath}. This is historical execution, not current freshness, agent completion, or integration.` }], details };
      } catch (error: any) {
        const message = error instanceof Error ? error.message : "Host check failed; inspect retained ownership";
        return { content: [{ type: "text", text: message }], details: { error: message } };
      }
    },
  });

  if (process.env.PI_SUBAGENT !== "1") pi.registerTool({
    name: "subagent_check_status",
    label: "Host check status",
    description: "Inspect a historical check and advisory cooperative observed freshness; not a security boundary, verification or integration.",
    parameters: Type.Object({ workspace: Type.String(), attempt: Type.String({ description: "Raw 32-character lowercase hexadecimal check attempt from subagent_check output; not a child attempt, check- prefix, or artifact path." }), cwd: Type.Optional(Type.String()) }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const details = inspectHostCheck({ ctx: ctx as any, ...params });
        return { content: [{ type: "text", text: JSON.stringify(details) }], details };
      } catch (error: any) {
        const message = error instanceof Error ? error.message : "Host check inspection failed; inspect retained evidence";
        return { content: [{ type: "text", text: message }], details: { error: message } };
      }
    },
  });

  // ── subagent tool ──
  pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Spawn a sub-agent in a dedicated terminal multiplexer pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Spawn a sub-agent in a dedicated terminal multiplexer pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      parameters: SubagentParams,

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }

        // Strict whitelist at every depth. The caller's permitted set is:
        //   • a restricted subagent (PI_SUBAGENT_ALLOWED) → only its pinned agents;
        //   • a top-level session → every discoverable agent, i.e. exactly what
        //     `subagents_list` shows.
        // Every spawn must name an agent in that set. The lone exception is a
        // top-level `fork: true` clone, which has no role and inherits the
        // caller's own already-trusted toolset. Without this guard a missing or
        // unknown `agent` silently launches an unrestricted, full-toolset child.
        const permittedAgents = SUBAGENT_ALLOWLIST
          ? [...SUBAGENT_ALLOWLIST]
          : discoverAgentDefinitions().map((a) => a.name);
        const permittedSet = new Set(permittedAgents);
        const permittedList = permittedAgents.join(", ") || "(none)";

        if (!params.agent) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You must specify which agent to spawn via the "agent" field. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: { error: "agent required" },
          };
        } else if (!permittedSet.has(params.agent)) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You may not spawn the "${params.agent}" agent — it is not ` +
                  `${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: {
              error: SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent",
            },
          };
        }

        // Preflight before mux checks or name reservation; never silently
        // launch an unstructured child for a structured request.
        if (params.outputSchema !== undefined) {
          await preflightStructuredOutput(params.outputSchema, loadAgentDefaults(params.agent)?.cli, _signal);
        }

        // Validate prerequisites (need mux + a session file to derive the
        // artifact dir that hosts this session's name registry).
        if (!isMuxAvailable()) {
          return muxUnavailableResult();
        }

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // This spawner session's artifact dir hosts its persistent name
        // registry (artifacts/<parentSessionId>/subagent-registry.json).
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );

        // Default the cosmetic pane label to the agent name when omitted,
        // disambiguating against running subagents, in-flight reservations, and
        // every name already in the registry — so names stay unique across the
        // whole session, running or finished. Reserve the chosen name
        // synchronously (before any await) so parallel spawns don't collide.
        let reservedName: string | null = null;
        if (params.name?.trim() && (readNameRegistry(parentArtifactDir)[params.name.trim()]?.structuredOutput !== undefined || readNameRegistry(parentArtifactDir)[params.name.trim()]?.workspace !== undefined)) {
          throw new Error("A structured subagent already owns that registered name; choose another name");
        }
        if (!params.name?.trim()) {
          const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
          params.name = uniqueRunningName(params.agent, registryNames);
          reservedName = params.name;
          liveRuntime.reserveName(reservedName);
        }

        // Launch the subagent (creates pane, sends command). Release the name
        // reservation once it registers in runningSubagents (or launch fails) —
        // from then on uniqueRunningName tracks it via the running map.
        let running;
        try {
          running = await launchSubagent(params, ctx, { signal: _signal }, {
            ...launchDependencies,
            registerStructured: (sessionFile, structuredOutput) => registerRequiredName(parentArtifactDir, params.name!, { sessionFile, sessionId: null, structuredOutput }),
            registerWorkspace: (sessionFile, workspace, structuredOutput) => registerRequiredName(parentArtifactDir, params.name!, { sessionFile, sessionId: null, workspace, ...(structuredOutput ? { structuredOutput } : {}) }),
          });
        } finally {
          if (reservedName) liveRuntime.releaseName(reservedName);
        }

        // Persist name → session so subagent_message({ name }) can resume this
        // subagent after it finishes (and after a pi restart). Done at launch,
        // not completion, so the handle exists even if the parent dies mid-run.
        if (!running.structuredOutput && !running.workspace) registerName(parentArtifactDir, running.name, {
          sessionFile: running.sessionFile,
          sessionId: getSessionId(running.sessionFile),
        });

        // Create a separate AbortController for the watcher
        // (the tool's signal completes when we return)
        const watcherAbort = new AbortController();
        running.abortController = watcherAbort;

        // Start widget refresh and status supervision when the first agent launches
        startWidgetRefresh();
        startStatusRefresh(pi);

        // Both initial and resumed attempts use the same publication boundary.
        watchAndPublish(running, watcherAbort.signal, { resumed: false });

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched and is now running in the background. ` +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.` +
                (running.workspace ? ` Workspace ${JSON.stringify(running.workspaceClaim?.name)} (${running.workspaceClaim?.access}): ${running.workspace.path}; branch: ${running.workspace.branch}. Original checkout not integrated.` : ""),
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            launchScriptFile: running.launchScriptFile,
            ...(running.workspace ? { workspace: { path: running.workspace.path, branch: running.workspace.branch, integrated: false, ...(running.workspaceClaim ? { name: running.workspaceClaim.name, access: running.workspaceClaim.access } : {}) } } : {}),
            status: "started",
          },
        };
      },

      renderCall(args, theme) {
        const partialArgs = args as Record<string, unknown>;
        const agentName =
          typeof partialArgs.agent === "string" && partialArgs.agent ? partialArgs.agent : "";
        const name =
          typeof partialArgs.name === "string" && partialArgs.name
            ? partialArgs.name
            : agentName || "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        // Only show the agent tag separately when a distinct cosmetic name was given.
        const agent =
          agentName && name !== agentName ? theme.fg("dim", ` (${agentName})`) : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${partialArgs.cwd}`)
          : "";
        let text =
          "○ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";

        // "Started" result — tool returned immediately
        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — started"),
            0,
            0,
          );
        }

        // Fallback (shouldn't happen)
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagents_list tool ──
  pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });



  // An invocation receipt is not a process, descendant, or task completion.
  pi.registerTool({
    name: "subagent_stop",
    label: "Request Subagent Abort",
    description: "Request native abort, or checkpoint-drain with explicit scope tree; checkpoint-status reads a request by ID. Tree drain counts managed child attempts only, not parent, workspace or unmanaged descendants. No request proves task success, exit or rollback.",
    parameters: Type.Object({ name: Type.Optional(Type.String()), action: StringEnum(["abort-request", "checkpoint-drain", "checkpoint-status", "subtree-stop-request", "subtree-stop-status"] as const), scope: Type.Optional(StringEnum(["tree"] as const)), requestId: Type.Optional(Type.String()) }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const allowedKeys = params.action === "checkpoint-drain" || params.action === "subtree-stop-request" ? ["action", "name", "scope"] : params.action === "checkpoint-status" || params.action === "subtree-stop-status" ? ["action", "requestId"] : ["action", "name"];
      if (Object.keys(params).some(key => !allowedKeys.includes(key))) throw new Error("Unexpected stop action argument.");
      if (params.action === "subtree-stop-request" || params.action === "subtree-stop-status") {
        const isStatus = params.action === "subtree-stop-status";
        if (isStatus ? (typeof params.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(params.requestId) || params.name !== undefined || params.scope !== undefined) : (params.scope !== "tree" || typeof params.name !== "string" || !params.name.trim() || params.requestId !== undefined)) throw new Error(isStatus ? "Subtree stop status requires only an exact requestId." : "Subtree stop requires name and explicit scope tree only.");
        const parentSessionId = ctx?.sessionManager?.getSessionId(), parentFile = ctx?.sessionManager?.getSessionFile?.();
        if (!parentSessionId || !parentFile) throw new Error("Subtree stop requires a persistent current parent identity.");
        if (signal?.aborted) throw new Error("Subtree stop cancelled before mutation.");
        const tree = await openExistingDelegationTree({ sessionFile: parentFile, inherited: process.env.PI_SUBAGENT_TREE_GRANT });
        if (isStatus) {
          const snapshot = await subtreeStopSnapshot(tree, params.requestId!);
          const participants = snapshot.fence.participants.map(p => {
            const b = snapshot.bindings.find(x => x.reservationAttempt === p.attempt);
            const evidence = b ? readNativeSubtreeStop({ sessionFile: p.session, attempt: b.runtimeAttempt, incarnation: b.incarnation, id: snapshot.fence.requestId, rootSession: tree.rootSession, reservationAttempt: p.attempt }) : null;
            const checkpoint = b?.checkpointId ? readNativeCheckpoint({ sessionFile: p.session, attempt: b.runtimeAttempt, incarnation: b.incarnation, id: b.checkpointId, rootSession: tree.rootSession, reservationAttempt: p.attempt }) : null;
            return { reservationAttempt: p.attempt, active: snapshot.activeAttempts.includes(p.attempt), binding: b ?? null, evidence, checkpoint };
          });
          const details = { requestId: params.requestId, fence: "persisted", participants };
          // Models receive content, not details. Expose state without copying
          // potentially sensitive checkpoint report bodies into the status text.
          const visible = participants.map(({ checkpoint, ...participant }) => ({ ...participant, checkpoint: checkpoint ? { request: checkpoint.request, receipt: checkpoint.receipt, reportAvailable: checkpoint.report !== null, reportConflict: checkpoint.reportConflict } : null }));
          return { content: [{ type: "text" as const, text: `Subtree stop ${params.requestId}: fence retained; receipt, shutdown and numeric exit are independent. No workspace or unmanaged process settlement is established. Active flags describe managed attempts, not OS liveness.\n${JSON.stringify({ ...details, participants: visible }, null, 2)}` }], details };
        }
        const matches = Array.from(runningSubagents.values()).filter(r => r.name === params.name!.trim() && r.parentSessionId === parentSessionId);
        if (matches.length !== 1 || !(matches[0].cli === undefined || matches[0].cli === "pi") || !matches[0].delegationReservation) throw new Error("Subtree stop requires exactly one currently owned managed native Pi child; no fallback.");
        const child = matches[0], reservation = child.delegationReservation!;
        liveRuntime.assertControllable(child);
        if (reservation.session !== child.sessionFile || reservation.tree.directory !== tree.directory || reservation.tree.parentSession !== tree.parentSession || reservation.tree.parentAttempt !== tree.parentAttempt) throw new Error("Subtree stop child is not owned by this tree parent.");
        const { incarnation } = preflightNativeSubtreeStop(child.sessionFile, child.id);
        const binding = { requestId: randomUUID(), ownerSession: tree.parentSession, ownerAttempt: tree.parentAttempt ?? null, targetSession: reservation.session, reservationAttempt: reservation.attempt, runtimeAttempt: child.id, incarnation };
        try { await fenceSubtreeStop(tree, binding, () => { try { liveRuntime.assertControllable(child); return !signal?.aborted && runningSubagents.get(child.id) === child && child.delegationReservation === reservation; } catch { return false; } }); }
        catch (cause) { throw new Error(`Subtree stop ${binding.requestId} fence failed or is uncertain; inspect tree before retrying.`, { cause }); }
        try {
          liveRuntime.assertControllable(child);
          if (runningSubagents.get(child.id) !== child || child.delegationReservation !== reservation) throw new Error("Subtree stop target ownership changed after fencing");
          const evidence = await sendNativeSubtreeStop({ sessionFile: binding.targetSession, attempt: child.id, incarnation, id: binding.requestId, rootSession: tree.rootSession, reservationAttempt: binding.reservationAttempt }, signal);
          return { content: [{ type: "text" as const, text: `Subtree stop ${binding.requestId}: tree fenced, receiver observed request only; inspect status. Exit and workspace settlement are not established.` }], details: { requestId: binding.requestId, fence: "persisted", ...evidence } };
        } catch (cause) { throw new Error(`Subtree stop ${binding.requestId} delivery failed or is uncertain; tree fence retained. Inspect status; no automatic retry.`, { cause }); }
      }
      if (params.action === "checkpoint-drain" || params.action === "checkpoint-status") {
        const isStatus = params.action === "checkpoint-status";
        if (isStatus ? (typeof params.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(params.requestId) || params.name !== undefined || params.scope !== undefined) : (params.scope !== "tree" || typeof params.name !== "string" || !params.name.trim() || params.requestId !== undefined)) throw new Error(isStatus ? "Checkpoint status requires only an exact requestId." : "Checkpoint drain requires name and explicit scope tree only.");
        const parentSessionId = ctx?.sessionManager?.getSessionId(), parentFile = ctx?.sessionManager?.getSessionFile?.();
        if (!parentSessionId || !parentFile) throw new Error("Checkpoint requires a persistent current parent identity.");
        if (signal?.aborted) throw new Error("Checkpoint cancelled before mutation.");
        const tree = await openExistingDelegationTree({ sessionFile: parentFile, inherited: process.env.PI_SUBAGENT_TREE_GRANT });
        if (isStatus) {
          const snapshot = await checkpointTreeSnapshot(tree, params.requestId!);
          const f = snapshot.fence;
          const evidence = readNativeCheckpoint({ sessionFile: f.targetSession, attempt: f.runtimeAttempt, incarnation: f.incarnation, id: f.requestId, rootSession: tree.rootSession, reservationAttempt: f.reservationAttempt });
          const details = { requestId: f.requestId, fence: "persisted", ...evidence, activeManagedAttempts: snapshot.activeManagedAttempts, drained: snapshot.drained, numericExit: "unavailable" };
          return { content: [{ type: "text" as const, text: `Checkpoint ${f.requestId}: managed attempts ${snapshot.activeManagedAttempts}; drained=${snapshot.drained}; report conflict=${evidence.reportConflict}. Parent, workspace and unmanaged descendants are not covered. Report is an agent assertion; exit is not established.` }], details };
        }
        const matches = Array.from(runningSubagents.values()).filter(r => r.name === params.name!.trim() && r.parentSessionId === parentSessionId);
        if (matches.length !== 1 || !(matches[0].cli === undefined || matches[0].cli === "pi") || !matches[0].delegationReservation) throw new Error("Checkpoint requires exactly one currently owned managed native Pi child; no fallback.");
        const child = matches[0], reservation = child.delegationReservation!;
        liveRuntime.assertControllable(child);
        if (reservation.session !== child.sessionFile || reservation.tree.directory !== tree.directory || reservation.tree.parentSession !== tree.parentSession || reservation.tree.parentAttempt !== tree.parentAttempt) throw new Error("Checkpoint child is not owned by this tree parent.");
        const { incarnation } = preflightNativeCheckpoint(child.sessionFile, child.id);
        const fence = { requestId: randomUUID(), ownerSession: tree.parentSession, ownerAttempt: tree.parentAttempt ?? null, targetSession: reservation.session, reservationAttempt: reservation.attempt, runtimeAttempt: child.id, incarnation };
        try { await fenceDelegationTree(tree, fence, () => { try { liveRuntime.assertControllable(child); return !signal?.aborted && runningSubagents.get(child.id) === child && child.delegationReservation === reservation; } catch { return false; } }); }
        catch (cause) { throw new Error(`Checkpoint ${fence.requestId} fence failed or is uncertain; inspect tree before retrying.`, { cause }); }
        try {
          liveRuntime.assertControllable(child);
          if (runningSubagents.get(child.id) !== child || child.delegationReservation !== reservation) throw new Error("Checkpoint target ownership changed after fencing");
          const evidence = await sendNativeCheckpoint({ sessionFile: fence.targetSession, attempt: child.id, incarnation, id: fence.requestId, rootSession: tree.rootSession, reservationAttempt: fence.reservationAttempt }, signal);
          return { content: [{ type: "text" as const, text: `Checkpoint ${fence.requestId}: tree fenced; runtime observed request only. Check status separately. No exit, task success or rollback established.` }], details: { requestId: fence.requestId, fence: "persisted", ...evidence } };
        } catch (cause) { throw new Error(`Checkpoint ${fence.requestId} delivery failed or is uncertain; tree fence retained. Inspect checkpoint-status; no automatic retry.`, { cause }); }
      }
      if (typeof params.name !== "string" || !params.name.trim() || params.action !== "abort-request" || params.scope !== undefined || params.requestId !== undefined) throw new Error("Provide name and explicit action abort-request; no other stop mode is supported.");
      const name = params.name.trim();
      const parentSessionId = ctx?.sessionManager?.getSessionId();
      if (typeof parentSessionId !== "string" || !parentSessionId) throw new Error("Abort request requires a current parent session identity.");
      const matches = Array.from(runningSubagents.values()).filter(r => r.name === name && r.parentSessionId === parentSessionId);
      if (matches.length !== 1 || !(matches[0].cli === undefined || matches[0].cli === "pi")) throw new Error(`Abort request requires exactly one currently tracked native Pi child named ${JSON.stringify(name)}; no resume or terminal fallback.`);
      const child = matches[0];
      liveRuntime.assertControllable(child);
      try {
        const receipt = await sendNativeAbortRequest({ sessionFile: child.sessionFile, attempt: child.id, signal });
        return { content: [{ type: "text" as const, text: `Native abort request ${receipt.id}: abort-invoked only; process, descendants, tool completion, persistence and shutdown are not established. Queued messages may be cleared or restored to the editor.` }], details: { ...receipt, name } };
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : "unknown error";
        throw new Error(`Abort request for ${JSON.stringify(name)} failed or is uncertain: ${reason}. No retry or terminal fallback.`, { cause });
      }
    },
  });

  // ── subagent_message tool ──
  pi.registerTool({
      name: "subagent_message",
      label: "Message Subagent",
      description:
        "Send a message to a subagent by name. Names are unique within your session and persist after a subagent finishes, " +
        "so the SAME name works whether the subagent is running or finished: if it is still running, your message steers its live session; " +
        "if it has finished, your message resumes that session and continues it. " +
        "`name` and `message` are both required, and `message` must be an actual instruction, question, or task — " +
        "placeholder text (\"…\", dots, empty) is rejected. " +
        "Running Pi children require native delivery, with a runtime-observed receipt or an actionable failure/uncertain outcome, without terminal fallback. External CLI children use unconfirmed terminal injection. " +
        "To answer a pending question, provide its exact questionId; this automatically selects native delivery. Ordinary messages are refused while a question is pending. Never guess or substitute a questionId. Steering does NOT, by itself, emit a new result. " +
        "Resuming is a fire-and-forget async call: when the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up. " +
        "DO NOT poll, sleep, tail logs, or read session files to detect completion — the harness handles delivery. " +
        "DO NOT fabricate or assume results. After calling, either end your turn or work on other independent tasks.",
      promptSnippet:
        "Message a subagent by name: steers it if running, resumes it if finished (same name either way). " +
        "`name` and `message` are required. Pi children require native delivery. Answer questions with their exact questionId (automatically native); ordinary messages cannot answer them. External CLI terminal injection is unconfirmed. Resuming delivers its result later as a steer message. " +
        "Do not poll or fabricate results.",
      parameters: Type.Object({
        name: Type.String({
          description:
            "Exact display name of the subagent. Steers it if it is still running; resumes its session if it has finished.",
        }),
        message: Type.String({
          description:
            "The message to deliver: a follow-up instruction for a running subagent, or the next task for a resumed session.",
        }),
        delivery: Type.Optional(StringEnum(["native", "terminal"] as const)),
        questionId: Type.Optional(Type.String({ description: "Exact pending question ID from the notification. Automatically selects native reply delivery; cannot resume or use terminal delivery." })),
      }),

      renderCall(args, theme) {
        const target = args.name ?? "(unknown)";
        return new Text(
          "○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — message"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;

        if (details?.status === "steered") {
          return new Text(
            theme.fg("warning", "?") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
              theme.fg("dim", " — terminal input injected; receipt unconfirmed"),
            0,
            0,
          );
        }

        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "Resume")) +
              theme.fg("dim", " — resumed"),
            0,
            0,
          );
        }

        // Fallback / error
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const requestedName = params.name?.trim();
        if (!requestedName) {
          const err = "Provide the subagent's `name` to steer (if running) or resume (if finished).";
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        if (params.delivery !== undefined && params.delivery !== "native" && params.delivery !== "terminal") throw new Error("Unsupported delivery; choose native or terminal.");
        if (params.questionId !== undefined && params.delivery === "terminal") throw new Error("questionId selects native reply delivery; terminal delivery is not supported");
        const matches = Array.from(runningSubagents.values()).filter((r) => r.name === requestedName);
        if (matches.length > 1) {
          const resolved = resolveRunningByName(requestedName);
          const err = "error" in resolved ? resolved.error : `Ambiguous subagent name "${requestedName}".`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }
        const runningMatch = matches[0];
        if (runningMatch) liveRuntime.assertControllable(runningMatch);
        const nativePi = runningMatch && (runningMatch.cli === undefined || runningMatch.cli === "pi");
        if (params.questionId !== undefined || params.delivery === "native" || nativePi) {
          if (!runningMatch || !nativePi) throw new Error(`Native delivery requires a currently running native Pi child named "${requestedName}"; it will not resume or use a terminal.`);
          return messageNativeSubagent(runningMatch, params, _signal);
        }
        // ── Steer a running subagent ──
        // A name that matches a currently-running subagent always steers it.
        if (runningMatch) {
          const dispatch = () => isMuxAvailable() ? handleSubagentSteer({ name: requestedName, message: params.message }) : muxUnavailableResult();
          return runningMatch.delegationReservation ? await dispatchSubtreeChildWork(runningMatch.delegationReservation, () => runningSubagents.get(runningMatch.id) === runningMatch, dispatch) : dispatch();
        }

        const muxAvailable = isMuxAvailable();
        if (!muxAvailable && (typeof ctx?.sessionManager?.getSessionDir !== "function" || typeof ctx?.sessionManager?.getSessionId !== "function")) return muxUnavailableResult();

        // ── Resume a finished session by name ──
        const message = params.message;
        if (isPlaceholderMessage(message)) {
          if (!muxAvailable) return muxUnavailableResult();
          const err =
            `Sub-agent "${requestedName}" has already finished. A placeholder message ` +
            `(${message ? `\"${message}\"` : "(empty)"}) carries no instruction — resuming with it ` +
            `would just re-run the session with no task and end it again. Send an actual ` +
            `follow-up question or task to resume it.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err, name: requestedName } };
        }
        const name = requestedName; // identity preservation: the resumed run reclaims its name
        const startTime = Date.now();
        const id = Math.random().toString(16).slice(2, 10);

        // Resolve the name to its session file via this session's registry.
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );
        const entry = resolveNameInRegistry(parentArtifactDir, requestedName);
        if (!entry) {
          if (!muxAvailable) return muxUnavailableResult();
          const known = Object.keys(readNameRegistry(parentArtifactDir));
          const err =
            `No subagent named "${requestedName}" in this session. ` +
            (known.length > 0
              ? `Known subagents: ${known.join(", ")}.`
              : "No subagents have been spawned in this session yet.");
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const sessionPath = entry.sessionFile;
        if (!sessionPath || !existsSync(sessionPath)) {
          if (entry.workspace !== undefined) throw new Error(`Managed workspace session is missing; retain and inspect ${entry.workspace.path}; no replacement was launched`);
          if (sessionPath) refuseWorkspaceResume(sessionPath);
          if (!muxAvailable) return muxUnavailableResult();
          const err =
            `Subagent "${requestedName}" is registered but its session file is gone ` +
            `(${sessionPath}). It cannot be resumed. Spawn a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        // Guard: never resume a session that is still running — two processes
        // mutating the same .jsonl corrupts it. Steer it by name instead.
        const canonicalSession = canonicalResultSessionPath(sessionPath);
        for (const r of runningSubagents.values()) {
          if (canonicalResultSessionPath(r.sessionFile) === canonicalSession) {
            const dispatch = () => (r.cli === undefined || r.cli === "pi")
              ? messageNativeSubagent(r, params, _signal)
              : muxAvailable ? handleSubagentSteer({ name: r.name, message: params.message }) : muxUnavailableResult();
            return r.delegationReservation ? await dispatchSubtreeChildWork(r.delegationReservation, () => runningSubagents.get(r.id) === r, dispatch) : dispatch();
          }
        }

        const retainedLoadout = readSubagentLoadout(sessionPath, entry.structuredOutput !== undefined || entry.workspace !== undefined);
        if (!retainedLoadout?.workspace) {
          refuseWorkspaceResume(sessionPath);
          if (entry.workspace !== undefined) throw new Error("Managed workspace resume refused: retained loadout missing or corrupt");
        }
        if (!muxAvailable) return muxUnavailableResult();

        // Reconstruct the sandbox from the snapshot written at spawn time.
        // Without it we cannot safely resume: relaunching bare would load every
        // global extension + the full toolset. Refuse rather than escalate.
        const loadout = retainedLoadout;
        if (!loadout) {
          const err =
            `Cannot safely resume "${requestedName}": no sandbox snapshot found for this session ` +
            `(it predates sandboxed resume, or its .loadout.json sidecar was removed). ` +
            `Resuming would relaunch with all global extensions and the full toolset, so this is refused. ` +
            `Re-run the task as a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const resumedSessionId = entry.sessionId ?? getSessionId(sessionPath) ?? requestedName;

        const { running, entryCountBefore } = await resumeGuard.run(sessionPath, markBackendUncertain => resumeSubagent(
          { name, message, sessionFile: sessionPath, loadout, id, startTime, expectedStructuredOutput: entry.structuredOutput, expectedWorkspace: entry.workspace }, ctx, { ...launchDependencies, markBackendUncertain },
        ));
        startWidgetRefresh();
        startStatusRefresh(pi);

        // Fire-and-forget watcher
        const watcherAbort = new AbortController();
        running.abortController = watcherAbort;

        watchAndPublish(running, watcherAbort.signal, { resumed: true, entryCountBefore, sessionId: resumedSessionId });

        return {
          content: [{ type: "text", text: `Session "${name}" resumed.${running.workspace ? ` Retained workspace ${JSON.stringify(running.workspaceClaim?.name)} (${running.workspaceClaim?.access}): ${running.workspace.path}; not integrated.` : ""}` }],
          details: {
            id,
            name,
            sessionId: resumedSessionId,
            sessionFile: sessionPath,
            launchScriptFile: running.launchScriptFile,
            ...(running.workspace ? { workspace: { path: running.workspace.path, branch: running.workspace.branch, integrated: false, ...(running.workspaceClaim ? { name: running.workspaceClaim.name, access: running.workspaceClaim.access } : {}) } } : {}),
            status: "started",
          },
        };
      },
    });

  // Human display controls only; no runtime removal, release or persistence.
  if (process.env.PI_SUBAGENT !== "1") pi.registerCommand("subagents", {
    description: "Widget visibility: /subagents dismiss <name> | dismiss --all | show dismissed",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) throw new Error("/subagents is a display-only UI command; use subagent_status to inspect retained records.");
      const parentId = ctx.sessionManager.getSessionId();
      if (typeof parentId !== "string" || !parentId.trim()) {
        ctx.ui.notify("Cannot identify the parent session; no widget visibility changed.", "error"); return;
      }
      const agents = [...runningSubagents.values()].filter(agent => agent.parentSessionId === parentId);
      const input = args.trim();
      if (input === "show dismissed") {
        for (const agent of agents) dismissedWidgetAttempts.delete(agent);
        updateWidget();
        ctx.ui.notify("Dismissed entries restored. Uncertain attempts still require reconciliation.", "info"); return;
      }
      const target = /^dismiss\s+(.+)$/.exec(input)?.[1].trim();
      if (!target) {
        ctx.ui.notify("Usage: /subagents dismiss <exact name> | dismiss --all | show dismissed. Use dismiss -- <name> to escape --all.", "warning"); return;
      }
      let selected: RunningSubagent[];
      if (target === "--all") selected = agents.filter(agent => agent.trackingState === "retained-uncertain");
      else {
        const name = target.startsWith("-- ") ? target.slice(3).trim() : target;
        selected = agents.filter(agent => agent.name === name);
        if (selected.length !== 1) {
          ctx.ui.notify(`Expected one child named ${JSON.stringify(name)} in this parent session; found ${selected.length}. No visibility changed.`, "error"); return;
        }
        if (selected[0].trackingState !== "retained-uncertain") {
          ctx.ui.notify("Only uncertain entries can be dismissed; active children remain visible.", "warning"); return;
        }
      }
      for (const agent of selected) dismissedWidgetAttempts.add(agent);
      updateWidget();
      ctx.ui.notify(`Dismissed ${selected.length} uncertain ${selected.length === 1 ? "entry" : "entries"} from the widget only. Ownership and guards remain; /subagents show dismissed restores them.`, "info");
    },
  });

  // /subagent command — spawn a subagent by name
  pi.registerCommand("subagent", {
    description: "Spawn a subagent: /subagent <agent> <task>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify("Usage: /subagent <agent> [task]", "warning");
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const defs = loadAgentDefaults(agentName);
      if (!defs) {
        ctx.ui.notify(
          `Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`,
          "error",
        );
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: "${agentName}", name: "${displayName}", task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const outcome = ["complete", "failed", "cancelled", "unknown"].includes(details.outcome)
          ? details.outcome : (details.exitCode != null || errorMessage) ? (details.exitCode !== 0 || errorMessage ? "failed" : "complete") : "unknown";
        const failed = outcome !== "complete";
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const stats = (details.stats ?? null) as SessionStats | null;
        const icon = failed
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const modelTag = stats?.model ? theme.fg("dim", ` (${stats.model})`) : "";
        const titleSegment = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag}${modelTag} ${theme.fg("dim", "—")} `;

        // Success: icon already conveys "completed", so show "N tools · duration"
        // like the in-process extension. Failure: surface the failure reason.
        let header: string;
        if (failed) {
          const reason = outcome === "failed" ? (errorMessage ? "failed (provider/agent error)" : "failed") : outcome;
          header = `${titleSegment}${theme.fg("error", reason)} ${theme.fg("dim", `· ${elapsed}`)}`;
        } else {
          const toolPart = details.outcome === "complete" ? "response available; task not verified" : stats ? `${stats.toolCount} tools · ${elapsed}` : elapsed;
          header = `${titleSegment}${theme.fg("dim", toolPart)}`;
        }

        // Usage line: ↑in ↓out R… W… $cost · context-gauge (color-coded by %).
        let usageLine: string | null = null;
        if (stats) {
          const segs = formatUsageSegments(stats).map((s) => theme.fg("dim", s));
          if (stats.contextTokens > 0) {
            const window = contextWindowFor(stats.model);
            const ctxStr = formatContextUsage(stats.contextTokens, window);
            const pct = window ? (stats.contextTokens / window) * 100 : 0;
            const coloredCtx =
              pct > 90 ? theme.fg("error", ctxStr) : pct > 70 ? theme.fg("warning", ctxStr) : theme.fg("dim", ctxStr);
            segs.push(coloredCtx);
          }
          if (segs.length > 0) usageLine = segs.join(theme.fg("dim", " "));
        }

        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove follow-up ref and leading label for display)
        const summary = rawContent
          .replace(/\n\nIf you need to follow up[\s\S]+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\(provider/agent error — auto-retry exhausted\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];
        if (usageLine) contentLines.push(usageLine);

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.name || details.sessionFile) {
            contentLines.push("");
            if (details.name) {
              contentLines.push(
                theme.fg(
                  "dim",
                  `Follow up (only if needed):  subagent_message({ name: "${details.name}", message: "<your follow-up>" })`,
                ),
              );
            }
            if (details.sessionFile) {
              contentLines.push(theme.fg("muted", `Session file: ${details.sessionFile}`));
            }
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_question message renderer ──
  pi.registerMessageRenderer("subagent_question", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = theme.fg("accent", "?");
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— asks a question")}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.question ?? "");
          contentLines.push("");
          contentLines.push(
            theme.fg("dim", details.questionId ? `Reply: subagent_message({ name: ${JSON.stringify(name)}, message: "<your reply>", questionId: ${JSON.stringify(details.questionId)} })` : `Legacy terminal-answer question: unsupported by native-only Pi messaging; use compatible parent/child versions.`),
          );
        } else {
          const preview = (details.question ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

}
// test
