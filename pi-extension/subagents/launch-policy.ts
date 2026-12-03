import { dirname, join } from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { shellEscape } from "./mux.ts";
import type { SubagentLoadout } from "./session.ts";

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * An agent is granted these (and this extension is loaded into its child
 * process) only when its frontmatter declares a non-empty `subagent_agents`.
 */
export const SPAWNING_TOOLS = [
  "subagent",
  "subagent_message",
  "subagent_stop",
  "subagents_list",
  "subagent_status",
] as const;

const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

/**
 * Build the child --tools allowlist.
 *
 * Pi 0.70+ applies --tools to built-in, extension, and custom tools. If a
 * subagent definition restricts tools to e.g. "read,bash,write", the child
 * control tools from subagent-done.ts would otherwise be hidden, leaving a
 * manually resumed or user-touched subagent unable to call ask_question.
 */
export function buildSubagentToolAllowlist(
  effectiveTools?: string,
  opts?: { grantSpawning?: boolean },
): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  const grantSpawning = opts?.grantSpawning ?? false;

  // No explicit tool restriction and no spawning grant → don't pass --tools at
  // all (the child keeps its default toolset).
  if (requested.length === 0 && !grantSpawning) return null;

  const allow = new Set(requested);
  if (grantSpawning) {
    for (const tool of SPAWNING_TOOLS) allow.add(tool);
  }
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

/**
 * Apply a loadout snapshot's sandbox to a pi command's `parts` array: model,
 * identity (system prompt), and the default-deny tool/extension restriction
 * (`--no-extensions` + `--tools` + one `-e` per tool-backing extension).
 *
 * This is the single source of truth for reconstructing a subagent's sandbox,
 * used both by the initial `launchSubagent` and by the `subagent_message`
 * resume path so the two can never drift. The env prefix is built separately
 * by buildSubagentEnvParts() (contract env: PI_SUBAGENT=1 always, plus
 * PI_SUBAGENT_AGENT / PI_SUBAGENT_ALLOWED / PI_CODING_AGENT_DIR); cwd is the
 * caller's responsibility.
 */
export function applySandboxToParts(
  parts: string[],
  loadout: SubagentLoadout,
  opts: { artifactDir: string; name: string },
  resolveToolExtension: (tool: string) => string | undefined,
): void {
  if (loadout.model) {
    const model = loadout.thinking ? `${loadout.model}:${loadout.thinking}` : loadout.model;
    parts.push("--model", shellEscape(model));
  }

  if (loadout.identity) {
    const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const spSafeName = opts.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const spPath = join(opts.artifactDir, `context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}.md`);
    mkdirSync(dirname(spPath), { recursive: true });
    writeFileSync(spPath, loadout.identity, "utf8");
    parts.push(flag, shellEscape(spPath));
  }

  // Default-deny: disable global extension discovery and re-enable only the
  // extensions backing the whitelisted tools. A null allowlist means the spawn
  // was intentionally unrestricted (e.g. a fork clone) and is replayed as-is.
  if (loadout.toolAllowlist) {
    parts.push("--no-extensions");
    parts.push("--tools", shellEscape(loadout.toolAllowlist));

    const extPaths = new Set<string>();
    for (const tool of loadout.toolAllowlist.split(",")) {
      const extPath = resolveToolExtension(tool);
      if (extPath && existsSync(extPath)) extPaths.add(extPath);
    }
    for (const extPath of extPaths) {
      parts.push("-e", shellEscape(extPath));
    }
  }
}

/**
 * Build positional prompts. Artifact content is combined with the first Pi
 * message, so an empty first message keeps subsequent /skill: prompts separate.
 */
export function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

/**
 * Build the env prefix parts for a subagent pi process.
 *
 * Single source of truth for the launch and resume paths so the two can never
 * drift (same pattern as applySandboxToParts).
 *
 * Contract env — consumed by extensions loaded into the subagent. Keep names
 * and invariants stable; document changes here and in the README:
 * - PI_SUBAGENT=1 — ALWAYS set, including agentless (fork) spawns. Marks this
 *   pi process as a subagent. The ask-user-questions extension keys off this
 *   to skip registering ask_user_question: subagents escalate via
 *   ask_question (subagent-done.ts) → orchestrator → top-level session, and
 *   must not open human-facing dialogs directly (which would also report
 *   blocked:question → tab badge/notification on the subagent tab).
 * - PI_SUBAGENT_STATUS_ALLOWED — explicitly 1 only when the captured tool
 *   allowlist grants status; 0 clears an inherited grant, including null loadouts.
 * - PI_SUBAGENT_AGENT — agent profile name; NOT set for agentless spawns.
 *   Consumers must tolerate absence (subagent-done.ts uses `?? ""`).
 *
 * Callers apply their own gating before calling:
 * - agentDir: resolved config dir or null (resume falls back to the parent's
 *   PI_CODING_AGENT_DIR).
 * - spawnable: the nested-spawn allowlist, or null when not granted.
 * - surface: pre-escaped shell fragment for PI_SUBAGENT_SURFACE (launch only;
 *   `"$REX_BLOCK"` in one-phase rex, the escaped surface id otherwise).
 */
export function statusAllowedByLoadout(toolAllowlist: string | null): boolean {
  return toolAllowlist !== null && toolAllowlist.split(",").some(tool => tool.trim() === "subagent_status");
}

export function buildSubagentEnvParts(input: {
  agentDir: string | null;
  spawnable: string[] | null;
  agent: string | null | undefined;
  name: string;
  autoExit: boolean;
  sessionFile: string;
  id: string;
  activityFile: string;
  surface?: string;
  statusAllowed?: boolean;
}): string[] {
  const parts: string[] = [];
  if (input.agentDir) {
    parts.push(`PI_CODING_AGENT_DIR=${shellEscape(input.agentDir)}`);
  }
  if (input.spawnable && input.spawnable.length > 0) {
    parts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(input.spawnable.join(","))}`);
  }
  parts.push("PI_SUBAGENT=1");
  parts.push(`PI_SUBAGENT_STATUS_ALLOWED=${input.statusAllowed ? 1 : 0}`);
  parts.push(`PI_SUBAGENT_NAME=${shellEscape(input.name)}`);
  if (input.agent) {
    parts.push(`PI_SUBAGENT_AGENT=${shellEscape(input.agent)}`);
  }
  if (input.autoExit) {
    parts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
  }
  parts.push(`PI_SUBAGENT_SESSION=${shellEscape(input.sessionFile)}`);
  parts.push(`PI_SUBAGENT_ID=${shellEscape(input.id)}`);
  parts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(input.activityFile)}`);
  if (input.surface !== undefined) {
    parts.push(`PI_SUBAGENT_SURFACE=${input.surface}`);
  }
  return parts;
}
