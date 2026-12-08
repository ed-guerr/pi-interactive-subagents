import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync, mkdirSync, rmSync, existsSync, readdirSync, symlinkSync, chmodSync, realpathSync, statSync, renameSync, unlinkSync, linkSync, closeSync, copyFileSync, fstatSync, watch } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { inspect } from "node:util";
import { visibleWidth } from "@mariozechner/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { watchSubagent } from "../pi-extension/subagents/runtime.ts";
import { createLiveSubagentRuntime } from "../pi-extension/subagents/live-runtime.ts";
import { launchSubagent } from "../pi-extension/subagents/launch.ts";
import { resumeSubagent as resume } from "../pi-extension/subagents/resume.ts";
import { getAvailableBackends } from "./integration/harness.ts";
import { EventMailbox, createTestHost, createFrozenTestHost } from "./integration/host.ts";
import { validateIntegrationConfig } from "./integration/config.ts";
import { prepareProbe, readProbe, classifyProbeRecord, ProbeLaunchGate, sessionFingerprint } from "./integration/probe.ts";
import { assertCompletion, assertQuestion, assertRestrictedResume, assertActiveTools } from "./integration/scenarios.ts";
import { surfaceScenario } from "./integration/surface-scenarios.ts";
import { runOwnedDriver } from "./integration/driver-controller.ts";
import { prepareRouting, buildRoutingEnvironment, buildRoutingBootstrapEnvironment } from "./integration/routing.ts";
import { prepareOwnedTmuxPlan, startOwnedTmuxContext } from "./integration/owned-tmux.ts";
import { openOwnedClaimJournal } from "./integration/owned-claim-journal.ts";
import { invokeStarted, waitForSession, completionScenario, questionScenario, restrictedResumeScenario } from "./integration/scenario-runner.ts";

describe("B6 public workspace discovery", () => {
  it("reports trusted opt-in, checks and actual resolved roles without executing or allocating", async () => {
    const root = mkdtempSync(join(tmpdir(), "b6-info-")), oldCwd = process.cwd(), oldConfig = process.env.PI_CODING_AGENT_DIR, oldChild = process.env.PI_SUBAGENT;
    mkdirSync(join(root, ".pi", "agents"), { recursive: true });
    const config = join(root, "config"); mkdirSync(config);
    try {
      process.chdir(root); process.env.PI_CODING_AGENT_DIR = config; delete process.env.PI_SUBAGENT;
      const mock = createMockExtensionApi(); subagentsModule.default(mock.api);
      const tool = mock.registeredTools.find(t => t.name === "subagent_workspace_info"); assert.ok(tool);
      const invoke = async (ctx: any, params: any = {}) => (await tool.execute("info", params, undefined, undefined, ctx)).details;
      const ctx = { cwd: root, isProjectTrusted: () => true };
      assert.equal((await invoke(ctx)).optIn, "absent");
      const opt = join(root, ".pi", "subagent-workflow.json"), checks = join(root, ".pi", "subagent-checks.json");
      writeFileSync(opt, JSON.stringify({ version: 1, enabled: true }));
      assert.match((await invoke(ctx)).checks.reason, /Missing/);
      assert.match((await invoke({ cwd: root })).blocker, /trusted/);
      assert.match((await invoke({ cwd: root, isProjectTrusted: () => false })).blocker, /trusted/);
      assert.match((await invoke(ctx, { cwd: config })).blocker, /match/);
      writeFileSync(opt, JSON.stringify({ version: 1, enabled: false })); assert.equal((await invoke(ctx)).optIn, "disabled");
      writeFileSync(opt, "{"); assert.match((await invoke(ctx)).blocker, /malformed/);
      writeFileSync(opt, JSON.stringify({ version: 2, enabled: true })); assert.match((await invoke(ctx)).blocker, /unsupported/);
      writeFileSync(opt, JSON.stringify({ version: 1, enabled: true })); writeFileSync(checks, "{"); assert.match((await invoke(ctx)).checks.reason, /Malformed/);
      const marker = join(root, "executed");
      writeFileSync(checks, JSON.stringify({ version: 1, checks: { unit: { command: ["touch", marker], cwd: ".", timeoutMs: 1000 } } }));
      const info = await invoke(ctx); assert.equal(info.eligibility, "project-opted-in"); assert.equal(info.readiness, "blocked"); assert.ok(info.blockers.some((b: string) => /Repository prerequisite/.test(b))); assert.ok(info.blockers.some((b: string) => /persistent parent/.test(b))); assert.ok(info.blockers.some((b: string) => /Rex backend/.test(b))); assert.deepEqual(info.checks.definitions.unit.command, ["touch", marker]);
      assert.equal(info.roles.find((r: any) => r.name === "implementer").write, "compatible"); assert.equal(info.roles.find((r: any) => r.name === "implementer").implementation, "compatible"); assert.equal(info.roles.find((r: any) => r.name === "reviewer").review, "compatible"); assert.notEqual(info.roles.find((r: any) => r.name === "reviewer").implementation, "compatible");
      writeFileSync(join(root, ".pi", "agents", "implementer.md"), "---\nname: implementer\ntools: read, write\nsubagent_agents: scout\n---\n");
      assert.match((await invoke(ctx)).roles.find((r: any) => r.name === "implementer").write, /nested spawning/);
      writeFileSync(join(root, ".pi", "agents", "implementer.md"), "---\nname: implementer\ntools: read\ndisable-model-invocation: true\n---\n");
      const readOnly = (await invoke(ctx)).roles.find((r: any) => r.name === "implementer");
      assert.equal(readOnly.write, "compatible"); assert.notEqual(readOnly.implementation, "compatible");
      writeFileSync(join(root, ".pi", "agents", "implementer.md"), "---\nname: implementer\ntools: read\ncli: other\n---\n");
      assert.match((await invoke(ctx)).roles.find((r: any) => r.name === "implementer").write, /native Pi/);
      writeFileSync(join(root, ".pi", "agents", "implementer.md"), "---\nname: implementer\n---\n");
      assert.match((await invoke(ctx)).roles.find((r: any) => r.name === "implementer").write, /unrestricted/);
      writeFileSync(join(root, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\ntools: read, bash\n---\n");
      assert.match((await invoke(ctx)).roles.find((r: any) => r.name === "reviewer").review, /review requires/);
      for (const role of info.roles) writeFileSync(join(root, ".pi", "agents", `${role.name}.md`), `---\nname: ${role.name}\ntools: read\n---\n`);
      const noWriter = await invoke(ctx); assert.ok(noWriter.roles.every((r: any) => r.implementation !== "compatible")); assert.ok(noWriter.blockers.some((b: string) => /implementer.*edit|implementer.*write/i.test(b)));
      writeFileSync(join(root, ".pi", "agents", "implementer.md"), "---\nname: implementer\ntools: read, bash\n---\n");
      assert.notEqual((await invoke(ctx)).roles.find((r: any) => r.name === "implementer").implementation, "compatible");
      for (const writerTool of ["edit", "write"]) {
        writeFileSync(join(root, ".pi", "agents", "implementer.md"), `---\nname: implementer\ntools: read, ${writerTool}\n---\n`);
        assert.equal((await invoke(ctx)).roles.find((r: any) => r.name === "implementer").implementation, "compatible");
      }
      assert.equal(existsSync(marker), false); assert.equal(existsSync(join(root, ".git")), false);
      process.env.PI_SUBAGENT = "1"; const child = createMockExtensionApi(); subagentsModule.default(child.api); assert.equal(child.registeredTools.some(t => t.name === "subagent_workspace_info"), false);
    } finally { process.chdir(oldCwd); restoreEnvVar("PI_CODING_AGENT_DIR", oldConfig); restoreEnvVar("PI_SUBAGENT", oldChild); }
  });
});

describe("B6 source preflight", () => {
  it("shares allocation preflight, reports dirty and non-root, and leaves index and workspaces untouched", async () => {
    const root = mkdtempSync(join(tmpdir(), "b6-source-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, timeout: 10000, stdio: "pipe", env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(root, "file"), "original"); git("add", "file"); git("commit", "-qm", "fixture"); mkdirSync(join(root, "sub"));
    const { inspectWorkspaceSource } = await import("../pi-extension/subagents/workspaces.ts");
    const index = join(root, ".git", "index"), before = readFileSync(index), beforeStat = statSync(index);
    assert.equal(inspectWorkspaceSource(root).root, realpathSync(root));
    assert.deepEqual(readFileSync(index), before); assert.equal(statSync(index).mtimeMs, beforeStat.mtimeMs); assert.equal(existsSync(join(root, ".git", "pi-managed-workspaces")), false);
    assert.throws(() => inspectWorkspaceSource(join(root, "sub")), /repository root/);
    writeFileSync(join(root, "file"), "changed"); assert.throws(() => inspectWorkspaceSource(root), /clean repository/);
  });
});

describe("B6 parent workflow guidance", () => {
  it("persists without duplication, fails closed when configured, and excludes children", () => {
    const root = mkdtempSync(join(tmpdir(), "b6-guidance-")); mkdirSync(join(root, ".pi"));
    const old = process.env.PI_SUBAGENT;
    try {
      delete process.env.PI_SUBAGENT;
      const handlers = new Map<string, any>(), mock = createMockExtensionApi(); mock.api.on = (name: string, fn: any) => { handlers.set(name, fn); };
      subagentsModule.default(mock.api); const hook = handlers.get("before_agent_start"); assert.ok(hook);
      const ctx = { cwd: root, isProjectTrusted: () => true }, event = { systemPrompt: "base" };
      assert.equal(hook(event, { cwd: root }), undefined);
      const opt = join(root, ".pi", "subagent-workflow.json"); writeFileSync(opt, JSON.stringify({ version: 1, enabled: true }));
      assert.match(hook(event, { cwd: root }).systemPrompt, /Stop.*no|Stop.*do not/s);
      const first = hook(event, ctx).systemPrompt; assert.match(first, /subagent_workspace_info/); assert.match(first, /explicit cwd/); assert.match(first, /freshness/);
      assert.match(first, /same named workspace/i); assert.match(first, /original.loadout resume/i); assert.match(first, /new workspace only.*explicit/i); assert.match(first, /same historical check/i);
      assert.match(first, /acknowledg.*not completion/i); assert.match(first, /do not poll.*subagent_status/i); assert.match(first, /end (?:your |the )?turn/i); assert.match(first, /no review or check.*automatic completion/i);
      assert.match(first, /read.only git (?:status|diff)/i); assert.match(first, /reviewer.*actual files/i); assert.match(first, /reviewer.*disclose/i);
      const ordering = ["completed retained edit", "scoped read-only git status and diff", "start read-only review", "matching review automatic completion", "inspect the OLD historical check", "run the current configured check", "inspect the NEW check attempt"];
      let previous = -1; for (const step of ordering) { const at = first.indexOf(step); assert.ok(at > previous, `missing or out of order: ${step}`); previous = at; }
      assert.match(first, /do not batch.*freshness.*review/i); assert.match(first, /review completes.*read-only.*once/i); assert.match(first, /ownership.*uncertain.*stop/i);
      assert.equal(hook({ systemPrompt: first }, ctx).systemPrompt, first);
      writeFileSync(opt, JSON.stringify({ version: 1, enabled: false })); assert.equal(hook({ systemPrompt: first }, ctx).systemPrompt, "base");
      writeFileSync(opt, "{"); assert.match(hook(event, ctx).systemPrompt, /malformed JSON/);
      process.env.PI_SUBAGENT = "1"; const childHandlers = new Map<string, any>(), child = createMockExtensionApi(); child.api.on = (name: string, fn: any) => { childHandlers.set(name, fn); }; subagentsModule.default(child.api); assert.equal(childHandlers.has("before_agent_start"), false);
    } finally { restoreEnvVar("PI_SUBAGENT", old); }
  });
});

describe("managed workspace allocation", () => {
  it("classifies Git availability, exit and uncertain worktree failures without leaking stderr", async () => {
    const { allocateWorkspace } = await import("../pi-extension/subagents/workspaces.ts");
    const root = createTestDir(), repo = join(root, "repo"), bin = join(root, "bin"), nonrepo = join(root, "nonrepo");
    mkdirSync(repo); mkdirSync(bin); mkdirSync(nonrepo);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8", timeout: 5000 }).trim();
    const git = (...args: string[]) => execFileSync(realGit, args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    const originalPath = process.env.PATH;
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "original"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      const owner = { parentSession: "parent", attempt: "attempt" };
      process.env.PATH = bin;
      await assert.rejects(allocateWorkspace({ cwd: repo, ...owner }), (e: any) => /rev-parse/i.test(e.message) && /not found|ENOENT/i.test(e.message) && !!e.cause);
      const stub = join(bin, "git"); writeFileSync(stub, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
      await assert.rejects(allocateWorkspace({ cwd: repo, ...owner }), (e: any) => /rev-parse/i.test(e.message) && /permission|EACCES|EPERM/i.test(e.message));
      unlinkSync(stub);
      process.env.PATH = originalPath;
      await assert.rejects(allocateWorkspace({ cwd: nonrepo, ...owner }), (e: any) => /rev-parse/i.test(e.message) && /exit.*128/i.test(e.message));
      const secret = "fixture-secret-do-not-disclose";
      writeFileSync(stub, `#!/bin/sh\ncase " $* " in *" worktree add "*) echo ${secret} >&2; exit 23;; esac\nexec ${shellEscape(realGit)} "$@"\n`, { mode: 0o755 });
      process.env.PATH = bin;
      await assert.rejects(allocateWorkspace({ cwd: repo, ...owner }), (e: any) => {
        const rendered = String(e.stack) + String(e.cause?.stack) + String(e.cause?.cause?.stack);
        return /uncertain/.test(e.message) && /records/.test(e.message) && /worktrees/.test(e.message) && /worktree.*exit.*23/i.test(e.cause?.message) && !rendered.includes(secret);
      });
      writeFileSync(stub, `#!/bin/sh\ncase " $* " in *" worktree add "*) kill -TERM $$;; esac\nexec ${shellEscape(realGit)} "$@"\n`);
      await assert.rejects(allocateWorkspace({ cwd: repo, ...owner }), (e: any) => /uncertain/.test(e.message) && /worktree.*SIGTERM/i.test(e.cause?.message));
      writeFileSync(stub, `#!/bin/sh\ncase " $* " in *" worktree add "*) exec /bin/sleep 20;; esac\nexec ${shellEscape(realGit)} "$@"\n`);
      await assert.rejects(allocateWorkspace({ cwd: repo, ...owner }), (e: any) => /uncertain/.test(e.message) && /records/.test(e.message) && /worktree.*timed out/i.test(e.cause?.message));
    } finally { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects executable repository configuration and hidden tracked changes without executing commands", async () => {
    const { allocateWorkspace } = await import("../pi-extension/subagents/workspaces.ts");
    const root = createTestDir(), repo = join(root, "repo"), marker = join(root, "executed"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: repo, timeout: 15000, stdio: "pipe" });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "original\n"); writeFileSync(join(repo, ".gitattributes"), "file filter=fixture\n"); git("add", "file", ".gitattributes"); git("commit", "-qm", "fixture");
      const owner = { cwd: repo, parentSession: "parent", attempt: "attempt" };
      git("config", "core.fsmonitor", `touch ${marker}`);
      await assert.rejects(allocateWorkspace(owner), /configuration|filter|unsupported/i); assert.equal(existsSync(marker), false);
      git("config", "--unset", "core.fsmonitor");
      git("config", "filter.fixture.smudge", `touch ${marker}`);
      await assert.rejects(allocateWorkspace(owner), /configuration|filter|unsupported/i); assert.equal(existsSync(marker), false);
      git("config", "--unset", "filter.fixture.smudge");
      for (const flag of ["assume-unchanged", "skip-worktree"]) {
        git("update-index", `--${flag}`, "file"); writeFileSync(join(repo, "file"), "changed\n");
        await assert.rejects(allocateWorkspace(owner), /index|sparse|unsafe/i);
        git("update-index", `--no-${flag}`, "file"); writeFileSync(join(repo, "file"), "original\n");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("allocates committed state and durably binds ownership without changing the source", async () => {
    const { allocateWorkspace, bindWorkspaceSession, validateWorkspaceSession } = await import("../pi-extension/subagents/workspaces.ts");
    const root = createTestDir(), repo = join(root, "repo"), home = join(root, "home");
    mkdirSync(repo); mkdirSync(home);
    const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "config"), GIT_TERMINAL_PROMPT: "0" };
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 15000 }).trim();
    try {
      git(repo, "init", "-q");
      git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file.txt"), "original\n");
      git(repo, "add", "file.txt"); git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      const head = git(repo, "rev-parse", "HEAD");
      const owner = { parentSession: "parent", attempt: "attempt" };
      writeFileSync(join(repo, "untracked"), "dirty");
      await assert.rejects(allocateWorkspace({ cwd: repo, ...owner }), /clean repository/);
      unlinkSync(join(repo, "untracked"));
      writeFileSync(join(repo, "file.txt"), "dirty\n");
      await assert.rejects(allocateWorkspace({ cwd: repo, ...owner }), /clean repository/);
      writeFileSync(join(repo, "file.txt"), "original\n");
      mkdirSync(join(repo, "subdir"));
      await assert.rejects(allocateWorkspace({ cwd: join(repo, "subdir"), ...owner }), /repository root/);
      const binding = await allocateWorkspace({ cwd: repo, ...owner });
      assert.equal(binding.head, head);
      assert.notEqual(binding.path, repo);
      assert.equal(readFileSync(join(binding.path, "file.txt"), "utf8"), "original\n");
      assert.equal(git(binding.path, "branch", "--show-current"), binding.branch);
      assert.deepEqual(JSON.parse(readFileSync(binding.recordPath, "utf8")), binding);
      const childBinding = bindWorkspaceSession(binding, join(root, "child.jsonl"));
      assert.deepEqual(JSON.parse(readFileSync(binding.recordPath + ".binding", "utf8")), childBinding);
      assert.throws(() => bindWorkspaceSession(binding, "other"), /EEXIST/);
      validateWorkspaceSession(childBinding);
      writeFileSync(binding.recordPath + ".binding", "{broken");
      assert.throws(() => validateWorkspaceSession(childBinding));
      unlinkSync(binding.recordPath + ".binding");
      assert.throws(() => validateWorkspaceSession(childBinding));
      writeFileSync(join(binding.path, "file.txt"), "changed\n");
      assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "original\n");
      assert.equal(git(repo, "status", "--porcelain"), "");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("structured final response evidence", () => {
  it("uses only the newest complete assistant within the exact snapshot boundary", async () => {
    const { extractStructuredFinalResponse, extractAssistantEvidence } = await import("../pi-extension/subagents/runtime.ts");
    const assistant = (text: string, stopReason = "stop") => ({ type: "message", message: { role: "assistant", stopReason, content: [{ type: "text", text }] } });
    const old = assistant('{"old":true}'), good = assistant('{"ok":true}'), later = assistant("later");
    assert.deepEqual(extractStructuredFinalResponse([old, good, later] as any, 1, 2), { status: "available", text: '{"ok":true}' });
    assert.deepEqual(extractStructuredFinalResponse([assistant("not json")] as any, 0, 1), { status: "available", text: "not json" });
    assert.deepEqual(extractStructuredFinalResponse([assistant("")] as any, 0, 1), { status: "available", text: "" });
    for (const reason of ["error", "aborted", "toolUse", "length", "unknown"]) {
      assert.equal(extractStructuredFinalResponse([old, assistant("", reason)] as any, 0, 2).status, "unavailable");
    }
    assert.equal(extractStructuredFinalResponse([old, { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text" }] } }] as any, 0, 2).status, "unavailable");
    assert.equal(extractStructuredFinalResponse([old, { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "x" }] } }] as any, 0, 2).status, "unavailable");
    assert.deepEqual(extractStructuredFinalResponse([{ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "a" }, { type: "text", text: "b" }] } }] as any, 0, 1), { status: "available", text: "a\nb" });
    for (const [start, end] of [[-1, 1], [0, 3], [2, 1], [0.5, 1], [1, 1]]) assert.equal(extractStructuredFinalResponse([old, good] as any, start, end).status, "unavailable");
    assert.equal(extractStructuredFinalResponse([{ type: "message", message: { role: "user", content: [] } }] as any, 0, 1).status, "unavailable");
    assert.equal(extractStructuredFinalResponse([old, { type: "message", message: { role: "assistant", stopReason: "stop", content: [] } }] as any, 0, 2).status, "unavailable");
    for (const role of ["user", "toolResult", "unknown"]) {
      assert.equal(extractStructuredFinalResponse([old, { type: "message", message: { role, content: [] } }] as any, 0, 2).status, "unavailable");
    }
    assert.equal(extractAssistantEvidence([old, assistant("")] as any).output, '{"old":true}');
  });
});

describe("retained structured output contract", () => {
  it("cleans failed private guidance writes and refuses existing paths", async () => {
    const { writePrivateGuidance } = await import("../pi-extension/subagents/session.ts");
    const dir = createTestDir(), path = join(dir, "guidance"), old = fs.fsyncSync;
    try {
      let calls = 0;
      fs.fsyncSync = ((fd: number) => { if (++calls === 1) throw new Error("injected fsync failure"); return old(fd); }) as typeof fs.fsyncSync;
      syncBuiltinESMExports();
      assert.throws(() => writePrivateGuidance(path, "secret"), /injected fsync/);
      assert.equal(existsSync(path), false);
      fs.fsyncSync = old; syncBuiltinESMExports();
      writeFileSync(path, "preserve");
      assert.throws(() => writePrivateGuidance(path, "secret"), /EEXIST/);
      assert.equal(readFileSync(path, "utf8"), "preserve");
      unlinkSync(path); symlinkSync(join(dir, "victim"), path);
      assert.throws(() => writePrivateGuidance(path, "secret"), /EEXIST|ELOOP/);
      assert.equal(existsSync(join(dir, "victim")), false);
    } finally { fs.fsyncSync = old; syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects unreadable required loadouts and safely registers prototype-named identities", async () => {
    const { writeRequiredSubagentLoadout, registerRequiredName, registerName, readNameRegistry, readSubagentLoadout } = await import("../pi-extension/subagents/session.ts");
    const dir = createTestDir(), session = join(dir, "child");
    const loadout: any = { agent: "worker", toolAllowlist: "read", model: null, thinking: null, systemPromptMode: null, identity: "x".repeat(2 * 1024 * 1024), spawnable: null, autoExit: true, cwd: dir, agentDir: null };
    try {
      assert.throws(() => writeRequiredSubagentLoadout(session, loadout), /bound|size|large/i);
      assert.equal(existsSync(session + ".loadout.json"), false);
      loadout.identity = "ok";
      writeRequiredSubagentLoadout(session, loadout);
      assert.deepEqual(readSubagentLoadout(session), loadout);
      const entry = { sessionFile: session, sessionId: null, structuredOutput: { version: 1 as const, digest: "a".repeat(64) } };
      registerRequiredName(dir, "__proto__", entry);
      assert.deepEqual(readNameRegistry(dir)["__proto__"], entry);
      assert.throws(() => registerRequiredName(dir, "oversized", { ...entry, sessionFile: "x".repeat(2 * 1024 * 1024) }), /bound|size|large/i);
      assert.deepEqual(readNameRegistry(dir)["__proto__"], entry);
      assert.equal(Object.hasOwn(readNameRegistry(dir), "oversized"), false);
      registerName(dir, "legacy-oversized", { ...entry, sessionFile: "x".repeat(2 * 1024 * 1024) });
      assert.deepEqual(readNameRegistry(dir)["__proto__"], entry);
      const registryPath = join(dir, "subagent-registry.json"); writeFileSync(registryPath, "{broken");
      registerName(dir, "legacy", entry);
      assert.equal(readFileSync(registryPath, "utf8"), "{broken");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("round-trips a supported schema whose escaped storage exceeds 40 KiB", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract, readStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const dir = mkdtempSync(join(tmpdir(), "structured-escaped-")), validator = new StructuredOutputValidator();
    try {
      const prepared = await validator.prepare(JSON.stringify({ const: "\\".repeat(12000) }));
      assert.equal(prepared.status, "valid");
      if (prepared.status !== "valid") throw new Error("preparation failed");
      assert.ok(Buffer.byteLength(prepared.descriptor.schema) < 32768);
      assert.ok(Buffer.byteLength(JSON.stringify(prepared.descriptor)) > 40960);
      const session = join(dir, "child");
      const marker = persistStructuredContract(session, prepared.descriptor);
      assert.deepEqual(readStructuredContract(session, marker), prepared.descriptor);
    } finally { await validator.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("persists and strictly reads a private session-bound descriptor without downgrade", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract, readStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const dir = mkdtempSync(join(tmpdir(), "structured-contract-")), session = join(dir, "child.jsonl");
    const validator = new StructuredOutputValidator();
    try {
      const prepared = await validator.prepare('{"type":"object"}');
      assert.equal(prepared.status, "valid");
      if (prepared.status !== "valid") throw new Error("preparation failed");
      assert.equal(readStructuredContract(session, undefined), undefined);
      const marker = persistStructuredContract(session, prepared.descriptor);
      assert.deepEqual(readStructuredContract(session, marker), prepared.descriptor);
      assert.throws(() => readStructuredContract(session, undefined), /marker/i);
      assert.throws(() => readStructuredContract(session, { ...marker, digest: "0".repeat(64) }), /digest|identity/i);
      assert.throws(() => readStructuredContract(session + "-other", marker), /missing/i);
      assert.throws(() => persistStructuredContract(session, prepared.descriptor), /exist/i);
      const path = session + ".structured-output.json", saved = readFileSync(path, "utf8");
      for (const patch of [{ version: 2 }, { sessionDigest: "0".repeat(64) }, { descriptor: { ...prepared.descriptor, digest: "0".repeat(64) } }]) {
        writeFileSync(path, JSON.stringify({ ...JSON.parse(saved), ...patch }));
        assert.throws(() => readStructuredContract(session, marker), /invalid|digest|identity/i);
      }
      writeFileSync(path, saved); chmodSync(path, 0o644);
      assert.throws(() => readStructuredContract(session, marker), /unsafe/i);
      chmodSync(path, 0o600); unlinkSync(path); symlinkSync(join(dir, "missing"), path);
      assert.throws(() => readStructuredContract(session, marker), /unsafe|ELOOP/i);
      unlinkSync(path);
      if (process.platform !== "win32") {
        execFileSync("mkfifo", [path], { env: { PATH: "/usr/bin:/bin", HOME: dir }, timeout: 5000, stdio: "pipe" });
        assert.throws(() => readStructuredContract(session, marker), /unsafe/i);
        unlinkSync(path);
      }
      assert.throws(() => readStructuredContract(session, marker), /missing/i);
      assert.throws(() => persistStructuredContract(join(dir, "missing-dir", "child"), prepared.descriptor));
    } finally { await validator.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("structured output validator foundation", () => {
  it("SV8 compares JSON data with prototype-named keys faithfully", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const cases = [
        ['{"const":{"constructor":{}}}', '{"constructor":{}}', 'valid'],
        ['{"const":{"valueOf":1,"toString":2,"__proto__":[{"constructor":0}]}}', '{"__proto__":[{"constructor":0}],"toString":2,"valueOf":1}', 'valid'],
        ['{"const":{"valueOf":1}}', '{"valueOf":2}', 'invalid'],
        ['{"enum":[{"constructor":{},"toString":1}]}', '{"toString":1,"constructor":{}}', 'valid'],
        ['{"enum":[{"constructor":{}}]}', '{"constructor":{"x":1}}', 'invalid'],
        ['{"type":"array","uniqueItems":true}', '[{"constructor":{}},{"constructor":{}}]', 'invalid'],
        ['{"type":"array","uniqueItems":true}', '[{"valueOf":1},{"valueOf":2}]', 'valid'],
        ['{"type":"array","uniqueItems":true}', '[{"__proto__":[-0]},{"__proto__":[0]}]', 'invalid'],
        ['{"type":"array","uniqueItems":true}', '["__proto__","__proto__"]', 'invalid'],
        ['{"const":{"hasOwnProperty":{"valueOf":false}}}', '{"hasOwnProperty":{"valueOf":false}}', 'valid'],
        ['{"const":[-0,{"b":2,"a":1}]}', '[0,{"a":1,"b":2}]', 'valid'],
        ['{"const":[1,2]}', '[2,1]', 'invalid'],
      ];
      for (const [schema, output, expected] of cases) {
        const p = await service.prepare(schema); assert.equal(p.status, "valid", schema);
        if (p.status === "valid") assert.equal((await service.validate(p.descriptor, output)).status, expected, `${schema} ${output}`);
      }
      const largeEnum = await service.prepare('{"enum":[' + Array.from({ length: 200 }, (_, i) => String(i)).join(',') + ',{"constructor":{}}]}');
      assert.equal(largeEnum.status, "valid");
      if (largeEnum.status === "valid") assert.equal((await service.validate(largeEnum.descriptor, '{"constructor":{}}')).status, "valid");
    } finally { await service.dispose(); }
  });

  it("SV8 does not falsely pass optimized string uniqueness for __proto__", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const p = await service.prepare('{"type":"array","items":{"type":"string"},"uniqueItems":true}');
      assert.equal(p.status, "valid");
      if (p.status === "valid") {
        const duplicate = await service.validate(p.descriptor, '["__proto__","__proto__"]');
        assert.deepEqual(duplicate, { status: "unavailable", reason: "string-uniqueness-unsupported" });
        assert.equal((await service.validate(p.descriptor, '["__proto__","other"]')).status, "valid");
        assert.equal((await service.validate(p.descriptor, '["x","x"]')).status, "invalid");
      }
      const referenced = await service.prepare('{"definitions":{"s":{"type":"array","items":{"type":["string"]},"uniqueItems":true}},"$ref":"#/definitions/s"}');
      assert.equal(referenced.status, "valid");
      if (referenced.status === "valid") assert.deepEqual(await service.validate(referenced.descriptor, '["__proto__","__proto__"]'), { status: "unavailable", reason: "string-uniqueness-unsupported" });
    } finally { await service.dispose(); }
  });

  it("SV9 supports local references to boolean schemas", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      for (const value of [true, false]) {
        for (const schema of [
          `{"definitions":{"f":${value}},"$ref":"#/definitions/f"}`,
          `{"definitions":{"f":${value},"alias":{"$ref":"#/definitions/f"}},"$ref":"#/definitions/alias"}`,
          `{"definitions":{"a":{"$id":"#a","allOf":[${value}]}},"$ref":"#a"}`,
        ]) {
          const p = await service.prepare(schema); assert.equal(p.status, "valid", schema);
          if (p.status === "valid") assert.equal((await service.validate(p.descriptor, 'null')).status, value ? "valid" : "invalid", schema);
        }
      }
    } finally { await service.dispose(); }
  });

  it("SV9 rejects unexpected reference-table shapes and preserves protocol truth", async () => {
    const { referencedSchemas } = await import("../pi-extension/subagents/structured-output-json.mjs");
    const root = { refs: { yes: true, no: false, object: { schema: { type: "string" }, root: {} } } };
    assert.deepEqual(referencedSchemas({ schemaEnv: { root } }), [true, false, { type: "string" }]);
    for (const refs of [null, [], { x: "unexpected" }, { x: { schema: null, root: {} } }, { x: { schema: true } }]) {
      assert.throws(() => referencedSchemas({ schemaEnv: { root: { refs } } }), /unexpected Ajv reference/);
    }
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    class Fake extends EventEmitter {
      reply: unknown;
      constructor(reply: unknown) { super(); this.reply = reply; }
      postMessage() { queueMicrotask(() => this.emit("message", this.reply)); }
      terminate() { return Promise.resolve(0); }
    }
    for (const [reply, reason] of [
      [{ status: "unavailable", reason: "schema-engine-unsupported" }, "schema-engine-unsupported"],
      [{ status: "invalid", reason: "schema-engine-unsupported" }, "malformed-reply"],
      [{ status: "unavailable", reason: "schema-engine-unsupported", extra: true }, "malformed-reply"],
    ] as const) {
      const service = new StructuredOutputValidator({ workerFactory: () => new Fake(reply) as any });
      try { assert.deepEqual(await service.prepare('true'), { status: "unavailable", reason }); }
      finally { await service.dispose(); }
    }
  });
  it("SV5 rejects a descriptor exceeding the canonical schema limit", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const result = await service.prepare('{"const":"' + '\ud800'.repeat(6000) + '"}');
      assert.equal(result.status, "invalid");
      if (result.status !== "valid") assert.equal(result.reason, "schema-size");
    } finally { await service.dispose(); }
  });

  it("SV6 never silently rounds JSON numbers at schema or output boundaries", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      for (const text of ['{"const":1e400}', '{"const":1e-400}', '{"const":9007199254740993}', '{"const":0.10000000000000001}']) {
        const p = await service.prepare(text);
        assert.equal(p.status, "invalid");
        if (p.status !== "valid") assert.equal(p.reason, "schema-number-unsupported");
      }
      for (const [schema, output] of [['{"const":9007199254740992}', '9007199254740993'], ['{"const":0}', '1e-400'], ['{"const":0.1}', '0.10000000000000001']]) {
        const p = await service.prepare(schema); assert.equal(p.status, "valid");
        if (p.status === "valid") assert.deepEqual(await service.validate(p.descriptor, output), { status: "unavailable", reason: "output-number-unsupported" });
      }
      const safe = await service.prepare('{"enum":[1,0.1,"1e400",["0.10000000000000001"]]}'); assert.equal(safe.status, "valid");
      if (safe.status === "valid") for (const value of ['1.0', '1e0', '0.1', '"1e400"', '["0.10000000000000001"]']) assert.equal((await service.validate(safe.descriptor, value)).status, "valid");
      for (const text of ['{"const":[1e999999999999999999999]}', '{"const":' + '1'.repeat(5000) + '}']) {
        const p = await service.prepare(text);
        assert.deepEqual(p, { status: "invalid", reason: "schema-number-unsupported" });
      }
      const any = await service.prepare('true');
      if (any.status === "valid") for (const output of ['[0,1e-9999999999999999999]', '1e400', '1'.repeat(5000)]) {
        assert.deepEqual(await service.validate(any.descriptor, output), { status: "unavailable", reason: "output-number-unsupported" });
      }
      for (const [schema, reason] of [['{"type":"number","multipleOf":0.1}', 'schema-multiple-of-unsupported'], ['{"type":"number","format":"int64"}', 'schema-format-unsupported'], ['{"type":"number","format":"float"}', 'schema-format-unsupported']]) {
        assert.deepEqual(await service.prepare(schema), { status: "invalid", reason });
      }
      const int32 = await service.prepare('{"type":"number","format":"int32"}'); assert.equal(int32.status, "valid");
      if (int32.status === "valid") {
        assert.equal((await service.validate(int32.descriptor, '2147483647')).status, "valid");
        assert.equal((await service.validate(int32.descriptor, '2147483648')).status, "invalid");
      }
    } finally { await service.dispose(); }
  });

  it("SV7 supports local anchors and harmless prototype-named literal data", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const anchor = await service.prepare('{"definitions":{"a":{"$id":"#a","type":"string"}},"$ref":"#a"}');
      assert.equal(anchor.status, "valid");
      if (anchor.status === "valid") {
        assert.equal((await service.validate(anchor.descriptor, '"ok"')).status, "valid");
        assert.equal((await service.validate(anchor.descriptor, '1')).status, "invalid");
      }
      assert.deepEqual(await service.prepare('{"definitions":{"a":{"$id":"#a","type":"string"}},"$ref":"#a","type":"number"}'), { status: "invalid", reason: "schema-ref-siblings" });
      assert.deepEqual(await service.prepare('{"default":{"type":"object","properties":{"__proto__":false}},"$ref":"#/default"}'), { status: "invalid", reason: "schema-prototype-key" });
      assert.deepEqual(await service.prepare('{"definitions":{"a":{"$id":"#a","type":"object","properties":{"__proto__":false}}},"$ref":"#a"}'), { status: "invalid", reason: "schema-prototype-key" });
      const literal = await service.prepare('{"const":{"properties":{"__proto__":1}}}');
      assert.equal(literal.status, "valid");
      if (literal.status === "valid") assert.equal((await service.validate(literal.descriptor, '{"properties":{"__proto__":1}}')).status, "valid");
    } finally { await service.dispose(); }
  });
  it("SV1 never accepts a numeric own __proto__ against a string property schema", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const result = await service.prepare('{"type":"object","properties":{"__proto__":{"type":"string"}}}');
      if (result.status === "valid") assert.equal((await service.validate(result.descriptor, '{"__proto__":1}')).status, "invalid");
      else assert.deepEqual(result, { status: "invalid", reason: "schema-prototype-key" });
    } finally { await service.dispose(); }
  });

  it("SV1 handles prototype-named properties without false results", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const named = await service.prepare('{"type":"object","properties":{"toString":{"type":"string"},"constructor":{"type":"integer"}},"required":["toString"],"additionalProperties":false}');
      assert.equal(named.status, "valid");
      if (named.status !== "valid") return;
      for (const [value, expected] of [['{}', 'invalid'], ['{"toString":"ok"}', 'valid'], ['{"toString":1}', 'invalid'], ['{"toString":"ok","constructor":1}', 'valid'], ['{"toString":"ok","constructor":"x"}', 'invalid']]) {
        assert.equal((await service.validate(named.descriptor, value)).status, expected);
      }
      const optional = await service.prepare('{"type":"object","properties":{"toString":{"type":"string"}}}');
      assert.equal(optional.status, "valid");
      if (optional.status === "valid") assert.equal((await service.validate(optional.descriptor, '{}')).status, "valid");
      const ref = await service.prepare('{"definitions":{"nested":{"type":"object","properties":{"constructor":{"type":"string"}},"required":["constructor"]}},"$ref":"#/definitions/nested"}');
      assert.equal(ref.status, "valid");
      if (ref.status === "valid") {
        assert.equal((await service.validate(ref.descriptor, '{}')).status, "invalid");
        assert.equal((await service.validate(ref.descriptor, '{"constructor":"ok"}')).status, "valid");
        assert.equal((await service.validate(ref.descriptor, '{"constructor":5}')).status, "invalid");
      }
      const required = await service.prepare('{"type":"object","required":["__proto__"]}');
      assert.deepEqual(required, { status: "invalid", reason: "schema-invalid" });
      const scoped = await service.prepare('{"$id":"https://example.test/root","definitions":{"x":{"$id":"nested","type":"string"}},"$ref":"nested"}');
      assert.equal(scoped.status, "valid");
      if (scoped.status === "valid") assert.equal((await service.validate(scoped.descriptor, '"ok"')).status, "valid");
      for (const text of ['{"constructor":false}', '{"toString":false}', '{"__proto__":false}',
        '{"default":{"constructor":false},"$ref":"#/default"}']) {
        assert.deepEqual(await service.prepare(text), { status: "invalid", reason: "schema-prototype-keyword" });
      }
      for (const text of ['{"type":"object","properties":{"__proto__":{"type":"string"}}}',
        '{"type":"object","dependencies":{"__proto__":["x"]}}',
        '{"patternProperties":{"__proto__":false}}', '{"definitions":{"__proto__":false}}',
        '{"definitions":{"safe":{"type":"object","properties":{"__proto__":false}}},"$ref":"#/definitions/safe"}']) {
        const result = await service.prepare(text);
        assert.deepEqual(result, { status: "invalid", reason: "schema-prototype-key" });
      }
    } finally { await service.dispose(); }
  });

  it("SV2 reports evaluation complexity as unavailable rather than invalid", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const p = await service.prepare('true');
      assert.equal(p.status, "valid");
      if (p.status !== "valid") return;
      assert.deepEqual(await service.validate(p.descriptor, '['.repeat(257) + '0' + ']'.repeat(257)), { status: "unavailable", reason: "output-complexity" });
      assert.equal((await service.validate(p.descriptor, '[')).status, "invalid");
      assert.equal((await service.validate(p.descriptor, '[]')).status, "valid");
      const malformedSchema = '{"type":"not-real"}';
      const forged = { ...p.descriptor, schema: malformedSchema, digest: createHash("sha256").update(malformedSchema).digest("hex") };
      assert.deepEqual(await service.validate(forged, 'null'), { status: "unavailable", reason: "schema-compile" });
    } finally { await service.dispose(); }
  });

  it("SV4 canonicalizes object keys recursively without changing arrays or prototype keys", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const a = await service.prepare('{"type":"object","properties":{"z":{"enum":[{"__proto__":1,"a":2},3]},"a":{"type":"string"}}}');
      const b = await service.prepare('{"properties":{"a":{"type":"string"},"z":{"enum":[{"a":2,"__proto__":1},3]}},"type":"object"}');
      const c = await service.prepare('{"properties":{"a":{"type":"string"},"z":{"enum":[3,{"a":2,"__proto__":1}]}},"type":"object"}');
      assert.equal(a.status, "valid"); assert.equal(b.status, "valid"); assert.equal(c.status, "valid");
      if (a.status !== "valid" || b.status !== "valid" || c.status !== "valid") return;
      assert.equal(a.descriptor.schema, b.descriptor.schema);
      assert.equal(a.descriptor.digest, b.descriptor.digest);
      assert.notEqual(a.descriptor.digest, c.descriptor.digest);
      assert.equal(Object.hasOwn(JSON.parse(a.descriptor.schema).properties.z.enum[0], "__proto__"), true);
      assert.equal((await service.validate(a.descriptor, '{"z":{"__proto__":1,"a":2}}')).status, "valid");
    } finally { await service.dispose(); }
  });
  it("prepares Draft7 schemas and validates exact JSON without coercion or defaults", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    try {
      const schema = JSON.stringify({ type: "object", required: ["items"], additionalProperties: false, properties: {
        items: { type: "array", items: { $ref: "#/definitions/item" } }, optional: { type: "string", default: "x" },
      }, definitions: { item: { enum: ["a", "b"] } } });
      const prepared = await service.prepare(schema);
      assert.equal(prepared.status, "valid");
      if (prepared.status !== "valid") return;
      assert.equal(Object.isFrozen(prepared.descriptor), true);
      assert.deepEqual(JSON.parse(prepared.descriptor.schema), JSON.parse(schema));
      const descriptorSchema = prepared.descriptor.schema;
      assert.equal((await service.validate(prepared.descriptor, '{"items":["a"]}')).status, "valid");
      assert.equal(prepared.descriptor.schema, descriptorSchema);
      for (const value of ['{"items":["c"]}', '{"items":[1]}', '{"items":[],"extra":1}', '{}', '```json\n{}\n```', '{} {}']) {
        assert.equal((await service.validate(prepared.descriptor, value)).status, "invalid");
      }
      assert.equal((await service.validate({ ...prepared.descriptor, schema: "true" }, "null")).status, "invalid");
      const defaults = await service.prepare('{"type":"object","required":["x"],"properties":{"x":{"type":"integer","default":1}}}');
      assert.equal(defaults.status, "valid");
      if (defaults.status === "valid") {
        assert.equal((await service.validate(defaults.descriptor, '{}')).status, "invalid");
        assert.equal((await service.validate(defaults.descriptor, '{"x":"1"}')).status, "invalid");
      }
      for (const [schemaText, output, expected] of [["true", "null", "valid"], ["false", "null", "invalid"],
        [JSON.stringify({ type: "string", format: "email" }), '"a@example.com"', "valid"],
        [JSON.stringify({ type: "string", format: "email" }), '"not-email"', "invalid"]]) {
        const p = await service.prepare(schemaText);
        assert.equal(p.status, "valid");
        if (p.status === "valid") assert.equal((await service.validate(p.descriptor, output)).status, expected);
      }
    } finally { await service.dispose(); }
  });

  it("rejects unsupported schemas and bounded inputs, and respects cancellation and disposal", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator();
    for (const [schema, reason] of [['{"$schema":"https://json-schema.org/draft/2020-12/schema"}', "schema-dialect"],
      ['{"type":"string","format":"invented"}', "schema-format"], ['{"$ref":"https://example.com/schema"}', "schema-reference"],
      ['{"unknownKeyword":true}', "schema-keyword"], ['{"$async":true}', "async-schema"], ['{', "schema-json"],
      [' '.repeat(32769), "schema-size"], [JSON.stringify({ enum: Array.from({ length: 11000 }, () => 0) }), "schema-complexity"]]) {
      const rejected = await service.prepare(schema);
      assert.equal(rejected.status, "invalid");
      if (rejected.status !== "valid") assert.equal(rejected.reason, reason);
    }
    assert.equal((await service.prepare('{"allOf":' + '['.repeat(80) + 'true' + ']'.repeat(80) + '}')).status, "invalid");
    const p = await service.prepare('true');
    assert.equal(p.status, "valid");
    if (p.status === "valid") assert.deepEqual(await service.validate(p.descriptor, ' '.repeat(16 * 1024 * 1024 + 1)), { status: "unavailable", reason: "output-size" });
    const controller = new AbortController(); controller.abort();
    assert.equal((await service.prepare('true', { signal: controller.signal })).status, "cancelled");
    await service.dispose();
    assert.equal((await service.prepare('true')).status, "unavailable");
  });

  it("reports worker start, exit, malformed protocol, and compile timeout distinctly", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    class Fake extends EventEmitter {
      mode: string;
      constructor(mode: string) { super(); this.mode = mode; }
      postMessage() {
        if (this.mode === "exit") queueMicrotask(() => this.emit("exit", 1));
        if (this.mode === "malformed") queueMicrotask(() => this.emit("message", { status: "valid", extra: true }));
      }
      terminate() { return Promise.resolve(0); }
    }
    for (const [mode, expected] of [["start", "worker-start"], ["exit", "worker-exit"], ["malformed", "malformed-reply"], ["hang", "timeout"]]) {
      const service = new StructuredOutputValidator({ deadlineMs: 40, workerFactory: () => {
        if (mode === "start") throw new Error("missing worker");
        return new Fake(mode) as any;
      } });
      try {
        const result = await service.prepare('true');
        assert.equal(result.status, "unavailable");
        if (result.status !== "valid") assert.equal(result.reason, expected);
      } finally { await service.dispose(); }
    }
  });

  it("retains capacity until termination, ignores duplicate replies, and awaits disposal", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    let release!: () => void;
    const terminated = new Promise<number>(resolve => { release = () => resolve(0); });
    let starts = 0;
    class Fake extends EventEmitter {
      postMessage() { this.emit("message", { status: "valid" }); this.emit("message", { status: "invalid", reason: "schema-invalid" }); }
      terminate() { return terminated; }
    }
    const service = new StructuredOutputValidator({ concurrency: 1, queueLimit: 0, deadlineMs: 1000, workerFactory: () => { starts++; return new Fake() as any; } });
    const first = service.prepare('true');
    await Promise.resolve();
    const second = await service.prepare('true');
    assert.equal(second.status, "unavailable");
    if (second.status !== "valid") assert.equal(second.reason, "capacity");
    let disposed = false;
    const disposal = service.dispose().then(() => { disposed = true; });
    await Promise.resolve();
    assert.equal(disposed, false);
    assert.equal(starts, 1);
    release();
    assert.equal((await first).status, "valid");
    await disposal;
    assert.equal(disposed, true);
  });

  it("retains uncertainty when worker termination fails", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    class Fake extends EventEmitter {
      postMessage() { queueMicrotask(() => this.emit("message", { status: "valid" })); }
      terminate() { return Promise.reject(new Error("termination failure")); }
    }
    const service = new StructuredOutputValidator({ workerFactory: () => new Fake() as any });
    const result = await service.prepare('true');
    assert.equal(result.status, "unavailable");
    if (result.status !== "valid") assert.equal(result.reason, "cleanup-uncertain");
    const next = await service.prepare('true');
    assert.equal(next.status, "unavailable");
    if (next.status !== "valid") assert.equal(next.reason, "cleanup-uncertain");
    await assert.rejects(service.dispose(), /termination could not be confirmed/);
  });

  it("cancels queued work and disposes active work without starting queued jobs", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    let starts = 0;
    class Fake extends EventEmitter {
      postMessage() {}
      terminate() { return Promise.resolve(0); }
    }
    const service = new StructuredOutputValidator({ concurrency: 1, queueLimit: 2, workerFactory: () => { starts++; return new Fake() as any; } });
    const active = service.prepare('true');
    const controller = new AbortController();
    const queued = service.prepare('true', { signal: controller.signal });
    const queued2 = service.prepare('true');
    const overflow = await service.prepare('true');
    assert.equal(overflow.status, "unavailable");
    if (overflow.status !== "valid") assert.equal(overflow.reason, "capacity");
    controller.abort();
    assert.equal((await queued).status, "cancelled");
    await service.dispose();
    assert.equal((await active).status, "cancelled");
    assert.equal((await queued2).status, "cancelled");
    assert.equal(starts, 1);
  });

  it("bounds catastrophic validation and releases workers on cancellation", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const service = new StructuredOutputValidator({ deadlineMs: 250 });
    try {
      const p = await service.prepare('{"type":"string","pattern":"^(a+)+$"}');
      assert.equal(p.status, "valid");
      if (p.status !== "valid") return;
      const result = await service.validate(p.descriptor, JSON.stringify('a'.repeat(10000) + '!'));
      assert.equal(result.status, "unavailable");
      assert.equal(result.reason, "timeout");
      const controller = new AbortController();
      const pending = service.validate(p.descriptor, JSON.stringify('a'.repeat(10000) + '!'), { signal: controller.signal });
      controller.abort();
      assert.equal((await pending).status, "cancelled");
    } finally { await service.dispose(); }
  });
});

describe("delegation tree limits", () => {
  it("linearizes concurrent spawn and resume with the fence in both orders", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, finishDelegation, reserveResume, fenceDelegationTree, checkpointTreeSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    for (const operation of ["spawn", "resume"]) for (const winner of ["admission", "fence"]) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "tree-linear-")));
      try {
        mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 4, maxDepth: 1, maxTotalLaunches: 8 }));
        const parent = join(dir, "parent"), child = join(dir, "child"), target = join(dir, "target");
        for (const p of [parent, child, target]) writeFileSync(p, "");
        const tree = (await openDelegationTree({ cwd: dir, sessionFile: parent }))!;
        if (operation === "resume") { const prior = await reserveDelegation(tree, { childSession: child, attempt: "prior", depth: 1 }); await bindDelegation(prior, { toolAllowlist: "read" }); await finishDelegation(prior); }
        await reserveDelegation(tree, { childSession: target, attempt: "target", depth: 1 });
        const fence = { requestId: "39d260f8-701f-40f5-ae73-9f855e706295", ownerSession: parent, ownerAttempt: null, targetSession: target, reservationAttempt: "target", runtimeAttempt: "runtime", incarnation: "b5b493a1-05de-44ff-b103-a8dd9e7e1b53" };
        const admit = () => operation === "spawn" ? reserveDelegation(tree, { childSession: child, attempt: "next", depth: 1 }) : reserveResume(tree, child, "next");
        let admission: Promise<any>;
        if (winner === "admission") {
          admission = admit();
          const fencing = fenceDelegationTree(tree, fence, () => true);
          await Promise.all([admission, fencing]);
          assert.equal((await checkpointTreeSnapshot(tree, fence.requestId)).activeManagedAttempts, 2);
        } else {
          let begin!: () => void; const started = new Promise<void>(resolve => { begin = resolve; });
          const fencing = fenceDelegationTree(tree, fence, () => { admission = admit(); begin(); return true; });
          await started; await fencing;
          await assert.rejects(admission!, /fenced/);
          assert.equal((await checkpointTreeSnapshot(tree, fence.requestId)).activeManagedAttempts, 1);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("linearizes subtree fencing against spawn and resume and retains unbound descendants", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, finishDelegation, reserveResume, fenceSubtreeStop, subtreeStopSnapshot, subtreeStopOwnerView, bindSubtreeStopChild } = await import("../pi-extension/subagents/delegation-limits.ts");
    for (const operation of ["spawn", "resume"]) for (const winner of ["admission", "fence"]) {
      const dir = realpathSync(createTestDir()), parent = join(dir, "parent"), target = join(dir, "target"), child = join(dir, "child");
      try {
        mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 4, maxDepth: 2, maxTotalLaunches: 8 }));
        for (const p of [parent, target, child]) writeFileSync(p, "");
        const tree = (await openDelegationTree({ cwd: dir, sessionFile: parent }))!, reservation = await reserveDelegation(tree, { childSession: target, attempt: "target", depth: 1 });
        const grant = await bindDelegation(reservation, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: target, inherited: grant }))!;
        if (operation === "resume") { const prior = await reserveDelegation(nested, { childSession: child, attempt: "prior", depth: 2 }); await bindDelegation(prior, { toolAllowlist: "read" }); await finishDelegation(prior); }
        const fence = { requestId: "39d260f8-701f-40f5-ae73-9f855e706295", ownerSession: parent, ownerAttempt: null, targetSession: target, reservationAttempt: "target", runtimeAttempt: "runtime", incarnation: "b5b493a1-05de-44ff-b103-a8dd9e7e1b53" };
        const admit = () => operation === "spawn" ? reserveDelegation(nested, { childSession: child, attempt: "next", depth: 2 }) : reserveResume(nested, child, "next");
        let admission: Promise<any>;
        if (winner === "admission") { admission = admit(); await Promise.all([admission, fenceSubtreeStop(tree, fence, () => true)]); }
        else { let begin!: () => void; const started = new Promise<void>(resolve => { begin = resolve; }); const fencing = fenceSubtreeStop(tree, fence, () => { admission = admit(); begin(); return true; }); await started; await fencing; await assert.rejects(admission!, /fenced/); }
        const snapshot = await subtreeStopSnapshot(tree, fence.requestId), view = await subtreeStopOwnerView(nested, fence.requestId);
        assert.deepEqual(snapshot.fence.participants.map(p => p.attempt), winner === "admission" ? ["target", "next"] : ["target"]);
        assert.deepEqual(view.unverifiedDescendants, winner === "admission" ? ["next"] : []);
        if (winner === "admission") {
          const childBinding = { reservationAttempt: "next", runtimeAttempt: "child-runtime", incarnation: fence.incarnation };
          await assert.rejects(bindSubtreeStopChild(nested, fence.requestId, childBinding, () => false), /ownership or loadout uncertain/);
          if (operation === "spawn") await assert.rejects(bindSubtreeStopChild(nested, fence.requestId, childBinding, () => true), /loadout uncertain/);
          else await bindSubtreeStopChild(nested, fence.requestId, childBinding, () => true); // Resume inherits the previously bound loadout.
          assert.equal((await subtreeStopSnapshot(tree, fence.requestId)).bindings.length, operation === "spawn" ? 1 : 2);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("persists a tree fence and counts previously admitted managed attempts", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, finishDelegation, reserveResume, fenceDelegationTree, checkpointTreeSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tree-checkpoint-")));
    try {
      mkdirSync(join(root, ".pi"));
      writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 3, maxDepth: 1, maxTotalLaunches: 6 }));
      const parent = join(root, "parent"), child = join(root, "child"), priorChild = join(root, "prior");
      writeFileSync(parent, ""); writeFileSync(child, ""); writeFileSync(priorChild, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: parent }))!;
      const prior = await reserveDelegation(tree, { childSession: priorChild, attempt: "prior", depth: 1 });
      await bindDelegation(prior, { toolAllowlist: "read" }); await finishDelegation(prior);
      const beforeFenceResume = await reserveResume(tree, priorChild, "resume-before-fence");
      const active = await reserveDelegation(tree, { childSession: child, attempt: "active", depth: 1 });
      const fence = { requestId: "39d260f8-701f-40f5-ae73-9f855e706295", ownerSession: parent, ownerAttempt: null, targetSession: child, reservationAttempt: "active", runtimeAttempt: "runtime", incarnation: "b5b493a1-05de-44ff-b103-a8dd9e7e1b53" };
      const stateBeforeFence = readFileSync(join(tree.directory, "state.json"));
      const heldLock = join(tree.directory, "lock"); mkdirSync(heldLock, { mode: 0o700 });
      try { await assert.rejects(fenceDelegationTree(tree, fence, () => true), /lock busy or abandoned/); }
      finally { rmSync(heldLock, { recursive: true }); }
      assert.deepEqual(readFileSync(join(tree.directory, "state.json")), stateBeforeFence);
      await assert.rejects(fenceDelegationTree(tree, fence, () => false), /ownership changed/);
      assert.deepEqual(readFileSync(join(tree.directory, "state.json")), stateBeforeFence);
      const originalRename = fs.renameSync, stateFile = join(tree.directory, "state.json");
      try {
        fs.renameSync = ((from: any, to: any) => { if (String(to) === stateFile) throw new Error("injected before atomic replacement"); return originalRename(from, to); }) as typeof fs.renameSync;
        syncBuiltinESMExports();
        await assert.rejects(fenceDelegationTree(tree, fence, () => true), /injected before atomic replacement/);
      } finally { fs.renameSync = originalRename; syncBuiltinESMExports(); }
      assert.deepEqual(readFileSync(stateFile), stateBeforeFence);
      const originalFsync = fs.fsyncSync;
      try {
        fs.fsyncSync = ((fd: number) => { if (fstatSync(fd).isDirectory()) throw new Error("injected after atomic replacement"); return originalFsync(fd); }) as typeof fs.fsyncSync;
        syncBuiltinESMExports();
        await assert.rejects(fenceDelegationTree(tree, fence, () => true), /injected after atomic replacement/);
      } finally { fs.fsyncSync = originalFsync; syncBuiltinESMExports(); }
      assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).version, 2);
      await assert.rejects(fenceDelegationTree(tree, fence, () => true), /already checkpoint fenced/);
      await assert.rejects(checkpointTreeSnapshot(tree, "wrong"), /not found/);
      assert.deepEqual(await checkpointTreeSnapshot(tree, fence.requestId), { fence, activeManagedAttempts: 2, drained: false });
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "new"), attempt: "new", depth: 1 }), /fenced/);
      await assert.rejects(reserveResume(tree, priorChild, "resume"), /fenced/);
      await finishDelegation(active);
      assert.equal((await checkpointTreeSnapshot(tree, fence.requestId)).drained, false);
      await finishDelegation(beforeFenceResume.reservation);
      assert.equal((await checkpointTreeSnapshot(tree, fence.requestId)).drained, true);
      await assert.rejects(reserveResume(tree, priorChild, "resume"), /fenced/);
      const statePath = join(tree.directory, "state.json"), saved = readFileSync(statePath, "utf8"), good = JSON.parse(saved);
      for (const invalid of [
        { ...good, policy: null },
        { ...good, fence: { ...good.fence, reservationAttempt: "missing" } },
        { ...good, fence: { ...good.fence, ownerAttempt: "wrong" } },
        { ...good, fence: { ...good.fence, ownerSession: child } },
        { ...good, fence: { ...good.fence, targetSession: priorChild } },
        { ...good, fence: { ...good.fence, runtimeAttempt: "" } },
        { ...good, fence: { ...good.fence, requestId: { toString: () => fence.requestId } } },
      ]) {
        writeFileSync(statePath, JSON.stringify(invalid));
        await assert.rejects(checkpointTreeSnapshot(tree, fence.requestId), /invalid checkpoint fence|unconfigured tree/i);
      }
      writeFileSync(statePath, saved);
      assert.equal((await checkpointTreeSnapshot(tree, fence.requestId)).drained, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("guards the authenticated resume snapshot before reservation writes", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, finishDelegation, reserveResume } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-resume-guard-"));
    try {
      mkdirSync(join(root, ".pi"));
      writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 5 }));
      const parent = join(root, "parent"), child = join(root, "child");
      writeFileSync(parent, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: parent }))!;
      const initial = await reserveDelegation(tree, { childSession: child, attempt: "initial", depth: 1 });
      await bindDelegation(initial, { outputSchema: { digest: "expected" }, toolAllowlist: "read" });
      await finishDelegation(initial);
      const state = join(tree.directory, "state.json"), grant = child + ".delegation-grant.json", loadout = child + ".loadout.json";
      const beforeState = readFileSync(state), beforeGrant = readFileSync(grant), authenticated = readFileSync(loadout);
      await assert.rejects(reserveResume(tree, child, "rejected", (snapshot: any) => {
        assert.equal(snapshot.outputSchema.digest, "expected");
        throw new Error("contract mismatch");
      }), /contract mismatch/);
      assert.deepEqual(readFileSync(state), beforeState);
      assert.deepEqual(readFileSync(grant), beforeGrant);
      writeFileSync(loadout, JSON.stringify({ outputSchema: { digest: "different" } }));
      await assert.rejects(reserveResume(tree, child, "altered", () => { throw new Error("guard must not see unauthenticated data"); }), /altered delegation grant\/loadout/);
      assert.deepEqual(readFileSync(state), beforeState);
      assert.deepEqual(readFileSync(grant), beforeGrant);
      writeFileSync(loadout, authenticated);
      const accepted = await reserveResume(tree, child, "accepted", (snapshot: any) => {
        assert.equal(snapshot.outputSchema.digest, "expected");
        // A replacement after authentication must not become the returned snapshot.
        writeFileSync(loadout, JSON.stringify({ outputSchema: { digest: "different" } }));
      });
      assert.equal(accepted.loadout.outputSchema.digest, "expected");
      writeFileSync(loadout, authenticated);
      await finishDelegation(accepted.reservation);
      const legacy = await reserveResume(tree, child, "ordinary");
      assert.equal(legacy.loadout.toolAllowlist, "read");
      await finishDelegation(legacy.reservation);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  for (const kind of ["configuration", "state", "grant"]) {
    it(`rejects a FIFO delegation ${kind} without blocking`, { skip: process.platform === "win32" }, async () => {
      const { openDelegationTree } = await import("../pi-extension/subagents/delegation-limits.ts");
      const root = realpathSync(mkdtempSync(join(tmpdir(), "tree-fifo-")));
      try {
        mkdirSync(join(root, ".pi"), { mode: 0o700 });
        const config = join(root, ".pi/subagent-limits.json"), session = join(root, "parent.jsonl");
        writeFileSync(config, JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }), { mode: 0o600 });
        writeFileSync(session, "", { mode: 0o600 });
        let fifo = kind === "configuration" ? config : session + ".delegation-grant.json";
        if (kind === "state") {
          const tree = (await openDelegationTree({ cwd: root, sessionFile: session }))!;
          fifo = join(tree.directory, "state.json");
        }
        if (existsSync(fifo)) unlinkSync(fifo);
        // Local fixture creation only: no terminal service or backend is invoked.
        execFileSync("mkfifo", [fifo], { env: { PATH: "/usr/bin:/bin", HOME: root }, timeout: 5000, killSignal: "SIGKILL", stdio: "pipe" });
        const script = `
          const { openDelegationTree } = await import(process.argv[1]);
          try {
            await openDelegationTree({ cwd: process.argv[2], sessionFile: process.argv[3] });
            process.stdout.write(JSON.stringify({ rejected: false }));
          } catch (error) {
            process.stdout.write(JSON.stringify({ rejected: true, error: String(error.message) }));
          }
        `;
        const output = execFileSync(process.execPath, ["--input-type=module", "-e", script,
          new URL("../pi-extension/subagents/delegation-limits.ts", import.meta.url).href, root, session], {
          env: { HOME: root }, timeout: 5000, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        });
        const result = JSON.parse(output);
        assert.equal(result.rejected, true);
        assert.equal(result.error, `Unsafe delegation file: ${fifo}`);
        assert.equal(statSync(fifo).isFIFO(), true);
        assert.equal(existsSync(session + ".loadout.json"), false);
        const treeDir = session + ".delegation-tree";
        if (existsSync(treeDir)) assert.equal(existsSync(join(treeDir, "lock")), false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  it("refuses a retained managed loadout without its inherited grant", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-missing-grant-"));
    try {
      mkdirSync(join(root, ".pi"));
      writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 2, maxTotalLaunches: 2 }));
      const parent = join(root, "parent.jsonl"), child = join(root, "child.jsonl");
      writeFileSync(parent, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: parent }))!;
      const reservation = await reserveDelegation(tree, { childSession: child, attempt: "child", depth: 1 });
      const inherited = await bindDelegation(reservation, { toolAllowlist: "read" });
      chmodSync(child + ".loadout.json", 0o644);
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: child, inherited }), /unsafe delegation file/i);
      unlinkSync(child + ".delegation-grant.json");
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: child, legacyChild: true }), /managed|grant/i);
      assert.equal(existsSync(child + ".delegation-anchor.json"), false);
      const uncertain = join(root, "uncertain.jsonl"); writeFileSync(uncertain, ""); writeFileSync(uncertain + ".loadout.json", "{", { mode: 0o600 });
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: uncertain, legacyChild: true }), /malformed/i);
      assert.equal(existsSync(uncertain + ".delegation-anchor.json"), false);
      const writable = join(root, "writable.jsonl"); writeFileSync(writable, ""); writeFileSync(writable + ".loadout.json", "{}", { mode: 0o600 }); chmodSync(writable + ".loadout.json", 0o664);
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: writable, legacyChild: true }), /unsafe delegation file/i);
      assert.equal(existsSync(writable + ".delegation-anchor.json"), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("recovers the same root after correcting invalid initial policy", async () => {
    const { openDelegationTree } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-policy-recovery-"));
    try {
      mkdirSync(join(root, ".pi")); const config = join(root, ".pi/subagent-limits.json");
      for (const [i, invalid] of ["{", JSON.stringify({ version: 2 })].entries()) {
        const session = join(root, `${i}.jsonl`); writeFileSync(session, ""); writeFileSync(config, invalid);
        await assert.rejects(openDelegationTree({ cwd: root, sessionFile: session }));
        assert.equal(existsSync(session + ".delegation-anchor.json"), false);
        assert.equal(existsSync(session + ".delegation-tree"), false);
        writeFileSync(config, JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 }));
        assert.ok(await openDelegationTree({ cwd: root, sessionFile: session }));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("freezes policy per root, validates strict input, and retains unconfigured roots", async () => {
    const { openDelegationTree, reserveDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-policy-"));
    try {
      mkdirSync(join(root, ".pi")); const config = join(root, ".pi/subagent-limits.json");
      const unconfigured = join(root, "unconfigured.jsonl"); writeFileSync(unconfigured, "");
      assert.equal(await openDelegationTree({ cwd: root, sessionFile: unconfigured }), null);
      writeFileSync(config, JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }));
      assert.equal(await openDelegationTree({ cwd: root, sessionFile: unconfigured }), null);
      const first = join(root, "first.jsonl"), second = join(root, "second.jsonl"); writeFileSync(first, ""); writeFileSync(second, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: first }))!;
      const alias = join(root, "alias"); symlinkSync(root, alias);
      assert.equal((await openDelegationTree({ cwd: alias, sessionFile: join(alias, "first.jsonl") }))!.directory, tree.directory);
      writeFileSync(config, JSON.stringify({ version: 1, maxActive: 0, maxDepth: 0, maxTotalLaunches: 0 }));
      const other = (await openDelegationTree({ cwd: root, sessionFile: second }))!;
      await reserveDelegation(tree, { childSession: join(root, "child.jsonl"), attempt: "first", depth: 1 });
      await assert.rejects(reserveDelegation(other, { childSession: join(root, "child2.jsonl"), attempt: "second", depth: 1 }), /depth/i);
      unlinkSync(config); assert.ok(await openDelegationTree({ cwd: root, sessionFile: first }));
      for (const [i, policy] of [{ version: 2, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 }, { version: 1, maxActive: -1, maxDepth: 1, maxTotalLaunches: 1 }, { version: 1, maxActive: 1.5, maxDepth: 1, maxTotalLaunches: 1 }, { version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1, extra: 1 }].entries()) {
        writeFileSync(config, JSON.stringify(policy)); const path = join(root, `invalid-${i}.jsonl`); writeFileSync(path, "");
        await assert.rejects(openDelegationTree({ cwd: root, sessionFile: path }), /invalid/i);
      }
      unlinkSync(config); const target = join(root, "target.json"); writeFileSync(target, "{}"); symlinkSync(target, config);
      const symlinkRoot = join(root, "symlink-root.jsonl"); writeFileSync(symlinkRoot, "");
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: symlinkRoot }));
      unlinkSync(join(first + ".delegation-tree", "state.json"));
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: first }), /missing/i);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("does not let late or duplicate pre-dispatch unwind release another attempt", async () => {
    const { openDelegationTree, reserveDelegation, unwindDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-unwind-"));
    try {
      mkdirSync(join(root, ".pi")); writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 }));
      const parent = join(root, "parent"); writeFileSync(parent, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: parent }))!;
      const first = await reserveDelegation(tree, { childSession: join(root, "child"), attempt: "first", depth: 1 });
      await unwindDelegation(first);
      const second = await reserveDelegation(tree, { childSession: join(root, "child"), attempt: "second", depth: 1 });
      await assert.rejects(unwindDelegation(first), /matches/i);
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "other"), attempt: "third", depth: 1 }), /active/i);
      await unwindDelegation(second);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fences all admissions while snapshotting only the target active subtree", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, subtreeStopSnapshot, subtreeStopOwnerView, dispatchSubtreeWork, dispatchSubtreeChildWork, finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "subtree-fence-")));
    try {
      mkdirSync(join(root, ".pi")); writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 4, maxDepth: 2, maxTotalLaunches: 5 }));
      const parent = join(root, "parent.jsonl"), child = join(root, "child.jsonl"), sibling = join(root, "sibling.jsonl");
      writeFileSync(parent, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: parent }))!;
      const target = await reserveDelegation(tree, { childSession: child, attempt: "target", depth: 1 });
      const grant = await bindDelegation(target, { toolAllowlist: "read" });
      const nested = (await openDelegationTree({ cwd: root, sessionFile: child, inherited: grant }))!;
      const grandchild = await reserveDelegation(nested, { childSession: join(root, "grandchild.jsonl"), attempt: "grandchild", depth: 2 });
      const siblingReservation = await reserveDelegation(tree, { childSession: sibling, attempt: "sibling", depth: 1 });
      const siblingGrant = await bindDelegation(siblingReservation, { toolAllowlist: "read" });
      const siblingTree = (await openDelegationTree({ cwd: root, sessionFile: sibling, inherited: siblingGrant }))!;
      let calls = 0; await dispatchSubtreeWork(nested, () => calls++); assert.equal(calls, 1);
      assert.equal(await dispatchSubtreeChildWork(target, () => true, () => "sent"), "sent");
      await assert.rejects(dispatchSubtreeChildWork(target, () => false, () => { throw new Error("must not dispatch"); }), /ownership changed/);
      const requestId = "00000000-0000-4000-8000-000000000001", incarnation = "00000000-0000-4000-8000-000000000002";
      const fence = await fenceSubtreeStop(tree, { requestId, incarnation, ownerSession: parent, ownerAttempt: null, targetSession: child, reservationAttempt: "target", runtimeAttempt: "runtime" }, () => true);
      assert.deepEqual(fence.participants.map(p => p.attempt), ["target", "grandchild"]);
      assert.equal(fence.participants[1].loadoutHash, null, "pre-admitted unbound participant stays visible");
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "late"), attempt: "late", depth: 1 }), /fenced/);
      await assert.rejects(dispatchSubtreeWork(nested, () => calls++), /rejected.*fence/i); assert.equal(calls, 1);
      await dispatchSubtreeWork(siblingTree, () => calls++); assert.equal(calls, 2, "untargeted sibling remains available for ordinary work");
      await assert.rejects(dispatchSubtreeChildWork(target, () => true, () => { throw new Error("must not dispatch"); }), /rejected.*fence/i);
      assert.equal(await dispatchSubtreeChildWork(siblingReservation, () => true, () => "sibling sent"), "sibling sent");
      assert.deepEqual((await subtreeStopSnapshot(tree, requestId)).activeAttempts, ["target", "grandchild"]);
      const ownerView = await subtreeStopOwnerView(nested, requestId);
      assert.deepEqual(ownerView.direct.map(p => p.attempt), ["grandchild"]);
      assert.deepEqual(ownerView.activeDescendants, ["grandchild"]);
      await assert.rejects(subtreeStopOwnerView(tree, requestId), /unavailable/);
      await finishDelegation(grandchild);
      assert.deepEqual((await subtreeStopSnapshot(tree, requestId)).activeAttempts, ["target"]);
      assert.deepEqual((await subtreeStopOwnerView(nested, requestId)).unverifiedDescendants, ["grandchild"], "absence from active ledger is not numeric exit evidence");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("linearizes owner and receiver work dispatch against the subtree fence in both orders", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, dispatchSubtreeWork, dispatchSubtreeChildWork } = await import("../pi-extension/subagents/delegation-limits.ts");
    for (const path of ["owner", "receiver"]) for (const first of ["dispatch", "fence"]) {
      const dir = realpathSync(createTestDir()), parent = join(dir, "parent"), child = join(dir, "child"), sibling = join(dir, "sibling");
      try {
        mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 }));
        const tree = (await openDelegationTree({ cwd: dir, sessionFile: parent }))!, target = await reserveDelegation(tree, { childSession: child, attempt: "target", depth: 1 });
        const grant = await bindDelegation(target, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!;
        const other = await reserveDelegation(tree, { childSession: sibling, attempt: "sibling", depth: 1 });
        const events: string[] = [];
        const dispatch = () => path === "owner" ? dispatchSubtreeChildWork(target, () => true, () => { events.push("dispatch"); }) : dispatchSubtreeWork(nested, () => { events.push("dispatch"); });
        const fence = () => fenceSubtreeStop(tree, { requestId: "39d260f8-701f-40f5-ae73-9f855e706295", incarnation: "b5b493a1-05de-44ff-b103-a8dd9e7e1b53", ownerSession: parent, ownerAttempt: null, targetSession: child, reservationAttempt: "target", runtimeAttempt: "runtime" }, () => true).then(() => { events.push("fence"); });
        const operations = first === "dispatch" ? [dispatch(), fence()] : [fence(), dispatch()];
        const results = await Promise.allSettled(operations);
        assert.equal(results[first === "dispatch" ? 1 : 0].status, "fulfilled");
        if (first === "dispatch") { assert.equal(results[0].status, "fulfilled"); assert.deepEqual(events, ["dispatch", "fence"]); }
        else { assert.equal(results[1].status, "rejected"); assert.match(String((results[1] as PromiseRejectedResult).reason), /rejected.*fence/i); assert.deepEqual(events, ["fence"]); }
        assert.equal(await dispatchSubtreeChildWork(other, () => true, () => "sibling available"), "sibling available");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("rejects stale and duplicate subtree controller, checkpoint and shutdown mutations", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, advanceSubtreeController, recordSubtreeCheckpointIntent, markSubtreeShutdown, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child");
    try {
      mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 })); writeFileSync(root, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "res", depth: 1 });
      const grant = await bindDelegation(res, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!;
      const requestId = "39d260f8-701f-40f5-ae73-9f855e706295", incarnation = "b5b493a1-05de-44ff-b103-a8dd9e7e1b53", binding = { reservationAttempt: "res", runtimeAttempt: "runtime", incarnation };
      await fenceSubtreeStop(tree, { requestId, ownerSession: root, ownerAttempt: null, targetSession: child, ...binding }, () => true);
      const advance = (identity = binding, owned = () => true) => advanceSubtreeController(nested, requestId, identity, ["unavailable"], "accepted", owned);
      await assert.rejects(advance({ ...binding, runtimeAttempt: "replacement" }), /stale|accepted/);
      await assert.rejects(advance({ ...binding, incarnation: "c5b493a1-05de-44ff-b103-a8dd9e7e1b53" }), /stale|accepted/);
      await assert.rejects(advance(binding, () => false), /stale|accepted/);
      await advance(); await assert.rejects(advance(), /already accepted/);
      const checkpoint = "55b11c6c-c547-45f0-b4e6-97c4f27ea215";
      await assert.rejects(recordSubtreeCheckpointIntent(nested, requestId, binding, checkpoint, () => false), /stale/);
      await recordSubtreeCheckpointIntent(nested, requestId, binding, checkpoint, () => true);
      await assert.rejects(recordSubtreeCheckpointIntent(nested, requestId, binding, checkpoint, () => true), /stale/);
      await assert.rejects(markSubtreeShutdown(nested, requestId, binding, "invoked", () => true), /stale/);
      await markSubtreeShutdown(nested, requestId, binding, "intent", () => true);
      await assert.rejects(markSubtreeShutdown(nested, requestId, binding, "intent", () => true), /stale/);
      await assert.rejects(markSubtreeShutdown(nested, requestId, binding, "invoked", () => false), /stale/);
      const b = (await subtreeStopSnapshot(tree, requestId)).bindings[0]; assert.equal(b.controller, "accepted"); assert.equal(b.checkpointId, checkpoint); assert.equal(b.shutdown, "intent"); assert.equal(b.numericExit, null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("fails closed on corrupt, unsupported, unsafe and partially written subtree state", { timeout: 6000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, advanceSubtreeController, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), originalRename = fs.renameSync;
    try {
      mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 })); writeFileSync(root, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "res", depth: 1 });
      const grant = await bindDelegation(res, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!;
      const requestId = "39d260f8-701f-40f5-ae73-9f855e706295", incarnation = "b5b493a1-05de-44ff-b103-a8dd9e7e1b53", binding = { reservationAttempt: "res", runtimeAttempt: "runtime", incarnation };
      await fenceSubtreeStop(tree, { requestId, ownerSession: root, ownerAttempt: null, targetSession: child, ...binding }, () => true);
      const file = join(tree.directory, "state.json"), saved = readFileSync(file, "utf8"), valid = JSON.parse(saved);
      for (const invalid of ["{", JSON.stringify({ ...valid, version: 99 }), JSON.stringify({ ...valid, bindings: [...valid.bindings, valid.bindings[0]] })]) {
        writeFileSync(file, invalid); await assert.rejects(subtreeStopSnapshot(tree, requestId), /Malformed|Invalid|duplicate|conflict/i); assert.equal(readFileSync(file, "utf8"), invalid);
      }
      writeFileSync(file, saved); fs.chmodSync(file, 0o644); await assert.rejects(subtreeStopSnapshot(tree, requestId), /Unsafe delegation file/); fs.chmodSync(file, 0o600);
      fs.renameSync(file, `${file}.saved`); fs.symlinkSync(`${file}.saved`, file);
      await assert.rejects(subtreeStopSnapshot(tree, requestId), (e: any) => e.code === "ELOOP");
      fs.unlinkSync(file); fs.renameSync(`${file}.saved`, file);
      mkdirSync(join(tree.directory, "lock"), { mode: 0o700 }); await assert.rejects(subtreeStopSnapshot(tree, requestId), /lock busy or abandoned/); fs.rmdirSync(join(tree.directory, "lock"));
      fs.renameSync = ((from: any, to: any) => { if (String(to) === file) throw Object.assign(new Error("injected state rename failure"), { code: "EIO" }); return originalRename(from, to); }) as typeof fs.renameSync; syncBuiltinESMExports();
      await assert.rejects(advanceSubtreeController(nested, requestId, binding, ["unavailable"], "accepted", () => true), (e: any) => e.code === "EIO");
      fs.renameSync = originalRename; syncBuiltinESMExports(); assert.equal(readFileSync(file, "utf8"), saved);
      assert.ok(fs.readdirSync(tree.directory).some(name => name.startsWith(".pending-")), "failed temporary state remains inspectable");
      assert.equal((await subtreeStopSnapshot(tree, requestId)).bindings[0].controller, "unavailable");
    } finally { fs.renameSync = originalRename; syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("records only current numeric exit-probe evidence through the production watcher adapter", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { recordSubtreePollExit } = await import("../pi-extension/subagents/tree-stop.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 }));
    writeFileSync(root, ""); writeFileSync(child, "");
    try {
      const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, reservation = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 });
      await bindDelegation(reservation, { toolAllowlist: "read" });
      const controller = new AbortController(), running: any = { id: "runtime", onePhase: true, delegationReservation: reservation };
      let result: any = { completionEvidence: "exit-probe", exitCode: 0 }, current = true;
      const poll = recordSubtreePollExit(async () => result, running, controller.signal, () => current);
      const invoke = () => poll("fake", controller.signal, {} as any);
      assert.deepEqual(await invoke(), result);
      assert.equal(JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).version, 1, "unfenced ordinary poll remains unchanged");
      const requestId = "00000000-0000-4000-8000-000000000011";
      await fenceSubtreeStop(tree, { requestId, incarnation: "00000000-0000-4000-8000-000000000012", ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "reservation", runtimeAttempt: "runtime" }, () => true);
      const numeric = async () => (await subtreeStopSnapshot(tree, requestId)).bindings[0].numericExit;
      for (result of [{ completionEvidence: "sentinel", exitCode: 0 }, { completionEvidence: "exit-probe" }, { completionEvidence: "exit-probe", exitCode: NaN }, { completionEvidence: "exit-probe", exitCode: "0" }]) { await invoke(); assert.equal(await numeric(), null); }
      result = { completionEvidence: "exit-probe", exitCode: 0 };
      current = false; await assert.rejects(invoke(), /ownership|binding/i); current = true;
      running.trackingState = "retained-uncertain"; await assert.rejects(invoke(), /ownership|binding/i); delete running.trackingState;
      const cancelled = new AbortController(); cancelled.abort();
      await assert.rejects(recordSubtreePollExit(async () => result, running, cancelled.signal, () => true)("fake", cancelled.signal, {} as any), /ownership|binding/i);
      const originalRename = fs.renameSync;
      try {
        fs.renameSync = (() => { const error: any = new Error("injected state persistence failure"); error.code = "EIO"; throw error; }) as typeof fs.renameSync; syncBuiltinESMExports();
        await assert.rejects(invoke(), /injected state persistence failure/);
      } finally { fs.renameSync = originalRename; syncBuiltinESMExports(); }
      assert.equal(await numeric(), null);
      await invoke(); assert.equal(await numeric(), 0);
      result = { completionEvidence: "exit-probe", exitCode: 7 }; await assert.rejects(invoke(), /conflicting/i);
      assert.deepEqual((await subtreeStopSnapshot(tree, requestId)).activeAttempts, ["reservation"], "adapter never releases the reservation");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("persists zero and nonzero numeric watcher exit before the existing watcher releases", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { recordSubtreePollExit } = await import("../pi-extension/subagents/tree-stop.ts");
    for (const code of [0, 7]) {
      const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child");
      try {
        mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 })); writeFileSync(root, ""); writeFileSync(child, "");
        const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, reservation = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 });
        await bindDelegation(reservation, { toolAllowlist: "read" });
        const requestId = "00000000-0000-4000-8000-000000000021";
        await fenceSubtreeStop(tree, { requestId, incarnation: "00000000-0000-4000-8000-000000000022", ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "reservation", runtimeAttempt: "runtime" }, () => true);
        const signal = new AbortController(), running: any = { id: "runtime", name: "leaf", task: "test", surface: "fake", startTime: Date.now(), onePhase: true, sessionFile: child, delegationReservation: reservation };
        const map = new Map([[running.id, running]]), current = () => map.get(running.id) === running;
        let observedBeforeRemoval: any;
        const poll = recordSubtreePollExit(async () => ({ completionEvidence: "exit-probe", exitCode: code }), running, signal.signal, current);
        const result = await watchSubagent(running, signal.signal, { getExitProbe: () => () => code, getModuleAbortSignal: () => signal.signal, pollForExit: poll, observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }), closeSurface() {}, isCurrent: current, remove(id: string) { observedBeforeRemoval = JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")); map.delete(id); }, release() {} });
        assert.equal(result.reportedExitCode, code);
        assert.equal(observedBeforeRemoval.bindings[0].numericExit, code);
        assert.equal(observedBeforeRemoval.attempts.find((a: any) => a.attempt === "reservation").active, false);
        const snapshot = await subtreeStopSnapshot(tree, requestId);
        assert.equal(snapshot.bindings[0].numericExit, code); assert.deepEqual(snapshot.activeAttempts, []); assert.equal(map.size, 0);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("binds descendant identity and enforces inherited limits across cwd", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-child-"));
    try {
      mkdirSync(join(root, ".pi")); writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 2, maxTotalLaunches: 3 }));
      const parent = join(root, "parent.jsonl"), child = join(root, "child.jsonl"); writeFileSync(parent, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: parent }))!;
      const a = await reserveDelegation(tree, { childSession: child, attempt: "a", depth: 1 });
      const grant = await bindDelegation(a, { toolAllowlist: "read", spawnable: ["nested"] });
      const nested = (await openDelegationTree({ cwd: "/", sessionFile: child, inherited: grant }))!;
      const b = await reserveDelegation(nested, { childSession: join(root, "grandchild.jsonl"), attempt: "b", depth: 2 });
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "sibling.jsonl"), attempt: "c", depth: 1 }), /active/i);
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: join(root, "different.jsonl"), inherited: grant }), /grant/i);
      await finishDelegation(a); await finishDelegation(a);
      await assert.rejects(openDelegationTree({ cwd: root, sessionFile: child, inherited: grant }), /state/i);
      await finishDelegation(b);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("retains honest state through partial write, rename, and directory fsync failures", async () => {
    const { openDelegationTree, reserveDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-fault-"));
    const originals = { write: fs.writeFileSync, rename: fs.renameSync, fsync: fs.fsyncSync };
    const restore = () => { fs.writeFileSync = originals.write; fs.renameSync = originals.rename; fs.fsyncSync = originals.fsync; syncBuiltinESMExports(); };
    try {
      mkdirSync(join(root, ".pi")); writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 }));
      const session = join(root, "root.jsonl"); writeFileSync(session, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: session }))!, state = join(tree.directory, "state.json");
      const old = readFileSync(state, "utf8");
      fs.writeFileSync = ((fd: any, data: any, ...args: any[]) => {
        if (typeof fd === "number" && typeof data === "string" && data.includes('"attempt":"partial"')) { (originals.write as any)(fd, data.slice(0, 20), ...args); throw Object.assign(new Error("partial write"), { code: "ENOSPC" }); }
        return (originals.write as any)(fd, data, ...args);
      }) as typeof fs.writeFileSync; syncBuiltinESMExports();
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "partial"), attempt: "partial", depth: 1 }), /partial write/);
      restore(); assert.equal(readFileSync(state, "utf8"), old);
      fs.renameSync = ((from: any, to: any) => { if (String(to) === state) throw Object.assign(new Error("rename failure"), { code: "EIO" }); return originals.rename(from, to); }) as typeof fs.renameSync; syncBuiltinESMExports();
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "rename"), attempt: "rename", depth: 1 }), /rename failure/);
      restore(); assert.equal(readFileSync(state, "utf8"), old);
      fs.fsyncSync = ((fd: number) => { if (fstatSync(fd).isFile()) throw Object.assign(new Error("file fsync failure"), { code: "EIO" }); return originals.fsync(fd); }) as typeof fs.fsyncSync; syncBuiltinESMExports();
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "fsync"), attempt: "fsync", depth: 1 }), /file fsync failure/);
      restore(); assert.equal(readFileSync(state, "utf8"), old);
      let renamed = false;
      fs.renameSync = ((from: any, to: any) => { const result = originals.rename(from, to); if (String(to) === state) renamed = true; return result; }) as typeof fs.renameSync;
      fs.fsyncSync = ((fd: number) => { if (renamed && fstatSync(fd).isDirectory()) throw Object.assign(new Error("directory fsync failure"), { code: "EIO" }); return originals.fsync(fd); }) as typeof fs.fsyncSync; syncBuiltinESMExports();
      await assert.rejects(reserveDelegation(tree, { childSession: join(root, "uncertain"), attempt: "uncertain", depth: 1 }), /directory fsync failure/);
      restore();
      const saved = JSON.parse(readFileSync(state, "utf8")); assert.equal(saved.attempts.length, 1); assert.equal(saved.attempts[0].attempt, "uncertain"); assert.equal(saved.attempts[0].active, true);
      assert.ok(readdirSync(tree.directory).some(n => n.startsWith(".pending-")));
    } finally { restore(); rmSync(root, { recursive: true, force: true }); }
  });
  it("serializes competing processes against one active slot", async () => {
    const { openDelegationTree } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-race-"));
    try {
      mkdirSync(join(root, ".pi")); writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }));
      const session = join(root, "root.jsonl"); writeFileSync(session, "");
      const tree = (await openDelegationTree({ cwd: root, sessionFile: session }))!;
      const url = new URL("../pi-extension/subagents/delegation-limits.ts", import.meta.url).href;
      const script = `import { reserveDelegation } from ${JSON.stringify(url)}; const tree = JSON.parse(process.argv[1]); try { await reserveDelegation(tree, { childSession: process.argv[2], attempt: process.argv[3], depth: 1 }); process.exitCode = 0; } catch (e) { if (!/active/i.test(String(e))) { console.error(e); process.exitCode = 2; } else process.exitCode = 1; }`;
      const run = (id: string) => new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(tree), join(root, `${id}.jsonl`), id], { env: { HOME: root }, stdio: ["ignore", "ignore", "pipe"] });
        let errors = ""; child.stderr.on("data", chunk => { errors += chunk; });
        const timer = setTimeout(() => { child.kill(); reject(new Error("owned test child timed out")); }, 5000);
        child.on("error", e => { clearTimeout(timer); reject(e); });
        child.on("exit", code => { clearTimeout(timer); if (code === null || code === 2) reject(new Error(`test child: ${errors}`)); else resolve(code); });
      });
      assert.deepEqual((await Promise.all([run("one"), run("two")])).sort(), [0, 1]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("pins policy and enforces active, depth and cumulative admissions", async () => {
    const { openDelegationTree, reserveDelegation, finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const root = mkdtempSync(join(tmpdir(), "tree-limits-"));
    try {
      mkdirSync(join(root, ".pi"));
      writeFileSync(join(root, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 2, maxTotalLaunches: 2 }));
      const session = join(root, "root.jsonl"); writeFileSync(session, "");
      const tree = await openDelegationTree({ cwd: root, sessionFile: session });
      assert.ok(tree);
      const first = await reserveDelegation(tree!, { childSession: join(root, "child.jsonl"), attempt: "a", depth: 1 });
      await assert.rejects(reserveDelegation(tree!, { childSession: join(root, "other.jsonl"), attempt: "b", depth: 1 }), /active/i);
      await finishDelegation(first);
      await finishDelegation(first);
      const second = await reserveDelegation(tree!, { childSession: join(root, "child.jsonl"), attempt: "c", depth: 1 });
      await finishDelegation(second);
      await assert.rejects(reserveDelegation(tree!, { childSession: join(root, "other.jsonl"), attempt: "d", depth: 1 }), /total/i);
      await assert.rejects(reserveDelegation(tree!, { childSession: join(root, "other.jsonl"), attempt: "e", depth: 3 }), /depth/i);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("owned Rex anchor preparation", () => {
  const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
  function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rap-"))), profile = join(root, "profile"), client = join(root, "client");
    mkdirSync(profile, { mode: 0o700 }); writeFileSync(client, "fake client", { mode: 0o700 }); chmodSync(client, 0o700);
    const node = realpathSync(process.execPath);
    return { root, options: { contextRoot: join(root, "ctx"), runId: "run-1", profile, nodePath: node, nodeSha256: hash(node), clientPath: client, clientSha256: hash(client), timeoutMs: 1000 } };
  }
  it("prepares an isolated pinned consumer bundle without executing it", async () => {
    const { prepareOwnedRexPlan, verifyOwnedRexPlan } = await import("./integration/owned-rex.ts"); const f = fixture();
    try {
      const p = prepareOwnedRexPlan({ ...f.options, anchorConsumer: { version: 1, lifetimeMs: 1000 } });
      const c = p.anchor.consumer!; assert.ok(c); assert.ok(Object.isFrozen(c));
      assert.notEqual(c.privateBin, p.privateBin); assert.equal(p.environment.PATH, p.privateBin);
      assert.deepEqual(JSON.parse(readFileSync(c.config, "utf8")), { version: 1, runId: p.runId, nonce: p.nonce, nodePath: p.node.path, nodeSha256: p.node.sha256, runnerSha256: c.runnerSha256, privateBin: c.privateBin, home: p.home, cwd: p.fixture, lifetimeMs: 1000 });
      assert.equal(hash(c.runner), c.runnerSha256); assert.equal(hash(c.runnerSource), c.runnerSha256);
      assert.equal(statSync(c.privateBin).mode & 0o7777, 0o700);
      for (const path of [c.config, c.runner, p.anchor.script]) assert.equal(statSync(path).mode & 0o7777, 0o600);
      const routing = (bin: string) => JSON.parse(Buffer.from(JSON.parse(readFileSync(join(bin, ".routing.json"), "utf8")).config, "base64").toString());
      assert.equal(Object.hasOwn(routing(p.privateBin), "attestation"), false);
      assert.deepEqual(routing(c.privateBin).attestation, { version: 1, runId: p.runId, nonce: p.nonce, receiptDir: p.state });
      for (const name of ["node-producer.json", "node-producer.tmp", "anchor-ready.json", "anchor-release.json"]) assert.equal(existsSync(join(p.state, name)), false);
      verifyOwnedRexPlan(p); assert.throws(() => verifyOwnedRexPlan({ ...p }));
      chmodSync(c.config, 0o644); assert.throws(() => verifyOwnedRexPlan(p));
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("builds a deeply frozen exact anchor session request without changing the fixture", async () => {
    const api = await import("./integration/owned-rex.ts"); const f = fixture();
    try {
      const p = api.prepareOwnedRexPlan({ ...f.options, anchorConsumer: { version: 1, lifetimeMs: 1000 } });
      const snapshot = (dir: string): unknown => readdirSync(dir).sort().map(name => {
        const path = join(dir, name), st = statSync(path);
        return [name, st.mode & 0o7777, st.isDirectory() ? snapshot(path) : hash(path)];
      });
      const before = snapshot(p.contextRoot);
      const build = (api as any).buildOwnedRexAnchorSessionRequest;
      assert.equal(typeof build, "function", "anchor session request builder must be exported");
      const first = build(p), second = build(p);
      assert.deepEqual(first, { label: p.runId, initial_windows: [{ window_label: p.runId, layout: { block: {
        flavor: "com.superlogical.terminal.shell", options: { shell: "none", command: ["node", p.anchor.script, p.anchor.consumer!.config], cwd: p.fixture, path_prepend: [p.anchor.consumer!.privateBin], exit: { on_completion: false } },
      } } }] });
      const frozen = (value: any) => { if (value && typeof value === "object") { assert.ok(Object.isFrozen(value)); for (const child of Object.values(value)) frozen(child); } };
      frozen(first); frozen(second); assert.deepEqual(second, first); assert.notEqual(second, first);
      assert.notEqual(p.anchor.consumer!.privateBin, p.privateBin);
      assert.deepEqual(snapshot(p.contextRoot), before);
      for (const name of ["node-producer.json", "node-producer.tmp", "anchor-ready.json", "anchor-ready.tmp", "anchor-release.json"]) assert.equal(existsSync(join(p.state, name)), false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("rejects legacy plans only after shared verification", async () => {
    const api = await import("./integration/owned-rex.ts"); const f = fixture();
    try {
      const p = api.prepareOwnedRexPlan(f.options);
      const build = (api as any).buildOwnedRexAnchorSessionRequest;
      assert.equal(typeof build, "function", "anchor session request builder must be exported");
      assert.throws(() => build(p), /anchor consumer.*opt.in/i);
      assert.throws(() => build({ ...p }), (e: any) => { assert.match(e.message, /plan verification failed/i); assert.match(String(e.cause), /provenance/i); return true; });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("preserves shared verification failure and cause for a tampered consumer", async () => {
    const api = await import("./integration/owned-rex.ts"); const f = fixture();
    try {
      const p = api.prepareOwnedRexPlan({ ...f.options, anchorConsumer: { version: 1, lifetimeMs: 1000 } });
      const build = (api as any).buildOwnedRexAnchorSessionRequest;
      assert.equal(typeof build, "function", "anchor session request builder must be exported");
      assert.throws(() => build({ ...p }), (e: any) => { assert.match(e.message, /plan verification failed/i); assert.match(String(e.cause), /provenance/i); return true; });
      writeFileSync(p.anchor.consumer!.config, "{}");
      assert.throws(() => build(p), (e: any) => { assert.match(e.message, /plan verification failed/i); assert.match(String(e.cause), /consumer file fingerprint/i); return true; });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("validates options before creating the root and preserves dotted legacy IDs", async () => {
    const { prepareOwnedRexPlan } = await import("./integration/owned-rex.ts"); const f = fixture();
    try {
      for (const value of [undefined, null, {}, { version: 2, lifetimeMs: 1000 }, { version: 1, lifetimeMs: 999 }, { version: 1, lifetimeMs: 120001 }, { version: 1, lifetimeMs: NaN }, { version: 1, lifetimeMs: 1000.5 }, { version: 1, lifetimeMs: "1000" }, { version: 1, lifetimeMs: 1000, extra: true }]) {
        assert.throws(() => prepareOwnedRexPlan({ ...f.options, anchorConsumer: value } as any)); assert.equal(existsSync(f.options.contextRoot), false);
      }
      for (const value of [{ version: 1, lifetimeMs: 1000 }, { version: 2, lifetimeMs: 1000 }]) {
        const inherited = Object.assign(Object.create({ anchorConsumer: value }), f.options);
        assert.throws(() => prepareOwnedRexPlan(inherited), /anchor consumer/i);
        assert.equal(existsSync(f.options.contextRoot), false);
      }
      assert.throws(() => prepareOwnedRexPlan({ ...f.options, runId: "run.dotted", anchorConsumer: { version: 1, lifetimeMs: 1000 } }));
      assert.equal(existsSync(f.options.contextRoot), false);
      const p = prepareOwnedRexPlan({ ...f.options, runId: "run.dotted" }); assert.equal("consumer" in p.anchor, false); assert.equal(existsSync(join(p.contextRoot, "anchor-bin")), false);
      assert.equal(existsSync(join(p.state, "anchor-config.json")), false); assert.equal(existsSync(join(p.state, "routing-runner.mjs")), false);
      assert.equal(p.environment.PATH, p.privateBin); assert.equal(hash(p.anchor.script), hash(p.anchor.source));
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("fails closed on staged files, manifests, wrappers, modes and symlinks", async () => {
    const { prepareOwnedRexPlan, verifyOwnedRexPlan } = await import("./integration/owned-rex.ts");
    const mutations: Array<(p: any) => void> = [
      p => writeFileSync(p.anchor.script, "drift"),
      p => writeFileSync(p.anchor.consumer.runner, "drift"),
      p => writeFileSync(p.anchor.consumer.config, "{}"),
      p => writeFileSync(join(p.anchor.consumer.privateBin, ".routing.json"), "{}"),
      p => writeFileSync(join(p.privateBin, ".routing.json"), "{}"),
      p => writeFileSync(join(p.anchor.consumer.privateBin, "node"), "drift"),
      p => chmodSync(p.anchor.consumer.privateBin, 0o755),
      p => chmodSync(p.anchor.consumer.runner, 0o644),
      p => { unlinkSync(p.anchor.consumer.config); symlinkSync(p.config, p.anchor.consumer.config); },
      p => unlinkSync(p.anchor.consumer.runner),
    ];
    for (const mutate of mutations) {
      const f = fixture(); try {
        const p = prepareOwnedRexPlan({ ...f.options, anchorConsumer: { version: 1, lifetimeMs: 120000 } });
        verifyOwnedRexPlan(p); mutate(p); assert.throws(() => verifyOwnedRexPlan(p));
      } finally { rmSync(f.root, { recursive: true, force: true }); }
    }
  });
  it("pins copied preparer source and permits later packets in shared validation", async () => {
    const f = fixture(); try {
      const modules = join(f.root, "modules"); mkdirSync(modules, { mode: 0o700 });
      for (const name of ["owned-rex.ts", "owned-claim-journal.ts", "rex-metadata.ts", "rex-identity-client.ts", "routing.ts", "routing-runner.mjs", "owned-rex-anchor.mjs", "owned-tmux-anchor.mjs"]) copyFileSync(fileURLToPath(new URL(`./integration/${name}`, import.meta.url)), join(modules, name));
      const { prepareOwnedRexPlan, verifyOwnedRexPlan } = await import(`file://${join(modules, "owned-rex.ts")}`);
      const p = prepareOwnedRexPlan({ ...f.options, anchorConsumer: { version: 1, lifetimeMs: 1000 } });
      writeFileSync(join(p.state, "node-producer.json"), "later packet"); verifyOwnedRexPlan(p);
      const sourceMode = statSync(p.anchor.source).mode & 0o7777;
      chmodSync(p.anchor.source, sourceMode ^ 0o100); assert.throws(() => verifyOwnedRexPlan(p)); chmodSync(p.anchor.source, sourceMode);
      writeFileSync(p.anchor.source, "source drift"); assert.throws(() => verifyOwnedRexPlan(p));
      copyFileSync(fileURLToPath(new URL("./integration/owned-rex-anchor.mjs", import.meta.url)), p.anchor.source);
      writeFileSync(p.anchor.consumer.runnerSource, "runner drift"); assert.throws(() => verifyOwnedRexPlan(p));
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("retains a partial anchor configuration write and its original cause", async () => {
    const { prepareOwnedRexPlan } = await import("./integration/owned-rex.ts"); const f = fixture();
    const state = join(f.options.contextRoot, "state"), target = join(state, "anchor-config.json");
    const original = fs.writeFileSync, fault = Object.assign(new Error("injected anchor config write"), { code: "EIO" });
    const options = { ...f.options, anchorConsumer: { version: 1 as const, lifetimeMs: 1000 } };
    try {
      let caught: any, intercepted = 0;
      try {
        fs.writeFileSync = ((path: any, data: any, opts: any) => {
          if (path === target) { intercepted++; original(path, "partial", { flag: "wx", mode: 0o600 }); throw fault; }
          return original(path, data, opts);
        }) as typeof fs.writeFileSync;
        syncBuiltinESMExports();
        try { prepareOwnedRexPlan(options); } catch (error) { caught = error; }
      } finally { fs.writeFileSync = original; syncBuiltinESMExports(); }
      assert.equal(intercepted, 1); assert.ok(caught instanceof Error); assert.match(caught.message, /write anchor configuration.*retain partial context/); assert.equal(caught.cause, fault);
      assert.equal(readFileSync(target, "utf8"), "partial"); assert.equal(statSync(target).mode & 0o7777, 0o600);
      assert.ok(existsSync(join(f.options.contextRoot, "bin", ".routing.json")));
      assert.ok(existsSync(join(f.options.contextRoot, "anchor-bin", ".routing.json")));
      assert.ok(existsSync(join(state, "routing-runner.mjs")));
      assert.equal(JSON.parse(readFileSync(join(state, "journal.json"), "utf8")).phase, "preparing");
      assert.throws(() => prepareOwnedRexPlan(options), /exclusive creation failed/);
      assert.equal(readFileSync(target, "utf8"), "partial");
    } finally { fs.writeFileSync = original; syncBuiltinESMExports(); rmSync(f.root, { recursive: true, force: true }); }
  });
  it("retains existing and partially prepared roots without repair", async () => {
    const { prepareOwnedRexPlan } = await import("./integration/owned-rex.ts"); const f = fixture();
    try {
      assert.throws(() => prepareOwnedRexPlan({ ...f.options, clientSha256: "0".repeat(64), anchorConsumer: { version: 1, lifetimeMs: 1000 } }), /retain partial context/);
      assert.equal(existsSync(join(f.options.contextRoot, "state", "journal.json")), true);
      assert.throws(() => prepareOwnedRexPlan({ ...f.options, anchorConsumer: { version: 1, lifetimeMs: 1000 } }), /exclusive creation failed/);
      assert.equal(existsSync(join(f.options.contextRoot, "state", "journal.json")), true);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});

describe("owned Rex server metadata client lifecycle", () => {
  function fake(pid?: number) {
    const child = new EventEmitter() as any;
    child.pid = pid; child.stdout = new PassThrough(); child.unref = () => {};
    child.kill = () => true;
    return child;
  }
  async function run(child: any, signal?: AbortSignal) {
    const { requestRexIdentity } = await import("./integration/rex-identity-client.ts");
    return requestRexIdentity({ executable: "/synthetic/client", endpoint: "unix:///synthetic/socket", env: {}, clientTimeout: 1000, until: Date.now() + 400, signal, stopSignal: new AbortController().signal }, (() => child) as any);
  }
  it("decodes UTF-8 split across client output chunks", async () => {
    const child = fake(17), pending = run(child); await new Promise(r => setImmediate(r));
    const bytes = Buffer.from(JSON.stringify({ instance: "synthetic-é" }));
    const split = bytes.indexOf(Buffer.from("é")) + 1;
    child.stdout.write(bytes.subarray(0, split)); child.stdout.write(bytes.subarray(split));
    child.emit("exit", 0, null); child.emit("close", 0, null);
    assert.deepEqual(await pending, { data: { instance: "synthetic-é" }, root: "exited" });
  });
  for (const [label, bytes] of [["invalid", Buffer.concat([Buffer.from('{"instance_id":"'), Buffer.from([0xff]), Buffer.from('"}')])], ["incomplete", Buffer.concat([Buffer.from('{"instance_id":"'), Buffer.from([0xc3])])]] as const) it(`rejects malformed UTF-8 metadata ${label}`, async () => {
    const child = fake(20), pending = run(child); await new Promise(r => setImmediate(r));
    child.stdout.write(bytes);
    child.emit("exit", 0, null); child.emit("close", 0, null);
    await assert.rejects(pending, (e: any) => { assert.equal(e.category, "metadata"); assert.equal(e.root, "exited"); assert.ok(e.cause); return true; });
  });
  it("enforces the client output limit in bytes", async () => {
    const valid = fake(18), first = run(valid); await new Promise(r => setImmediate(r));
    const payload = Buffer.from(JSON.stringify({ value: "é".repeat(32761) }));
    assert.equal(payload.length, 65534);
    valid.stdout.write(payload); valid.emit("exit", 0, null); valid.emit("close", 0, null);
    assert.equal(((await first).data as any).value.length, 32761);
    const oversized = fake(19), second = run(oversized); await new Promise(r => setImmediate(r));
    oversized.stdout.write(Buffer.alloc(65537, 0x20)); oversized.emit("exit", null, "SIGTERM");
    await assert.rejects(second, (e: any) => { assert.match(e.message, /exceeds limit/); assert.equal(e.root, "exited"); return true; });
  });
  it("never equates async spawn error and stream close with observed root exit", async () => {
    const child = fake(); const promise = run(child);
    await new Promise(r => setImmediate(r));
    child.emit("error", new Error("spawn ENOENT")); child.emit("close", -2, null);
    await assert.rejects(promise, (e: any) => { assert.equal(e.root, "not-started"); assert.match(e.cause.message, /spawn ENOENT/); return true; });
  });
  it("retains cancellation and a subsequent no-PID spawn error without asserting exit", async () => {
    const child = fake(), abort = new AbortController(), pending = run(child, abort.signal);
    await new Promise(r => setImmediate(r)); abort.abort(); child.emit("error", new Error("late spawn ENOENT"));
    await assert.rejects(pending, (e: any) => {
      assert.equal(e.category, "cancellation"); assert.equal(e.root, "not-started");
      assert.match(e.cause.errors.map((x: Error) => x.message).join(" "), /late spawn ENOENT/); return true;
    });
  });
  it("records exit despite a retained pipe and never treats close alone as exit", async () => {
    const exited = fake(11), first = run(exited);
    await new Promise(r => setImmediate(r)); exited.emit("exit", 0, null);
    await assert.rejects(first, (e: any) => { assert.equal(e.root, "exited"); return true; });
    const unknown = fake(12), second = run(unknown);
    await new Promise(r => setImmediate(r)); unknown.emit("close", 0, null);
    await assert.rejects(second, (e: any) => { assert.equal(e.root, "unknown"); return true; });
  });
  it("bounds unconfirmed termination and preserves both signal errors despite late events", async () => {
    const child = fake(13), abort = new AbortController();
    child.kill = (signal: string) => { throw new Error(`failed ${signal}`); };
    const pending = run(child, abort.signal); await new Promise(r => setImmediate(r)); abort.abort();
    let failure: any;
    try { await pending; assert.fail("request succeeded"); } catch (e) { failure = e; }
    assert.equal(failure.root, "unknown");
    const flatten = (e: any): string => !e ? "" : `${e.message} ${flatten(e.cause)} ${(e.errors || []).map(flatten).join(" ")}`;
    assert.match(flatten(failure), /failed SIGTERM/); assert.match(flatten(failure), /failed SIGKILL/);
    child.emit("exit", 0, null); child.emit("close", 0, null); child.emit("error", new Error("late")); abort.abort();
    assert.equal(failure.root, "unknown");
    assert.equal(child.listenerCount("exit"), 0); assert.equal(child.listenerCount("close"), 0);
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  });
  it("reports rejected signal attempts without claiming exit", async () => {
    const child = fake(15), abort = new AbortController(); child.kill = () => false;
    const pending = run(child, abort.signal); await new Promise(r => setImmediate(r)); abort.abort();
    child.emit("error", new Error("signal emitted error"));
    await assert.rejects(pending, (e: any) => {
      assert.equal(e.root, "unknown");
      const details = e.cause.errors.map((x: Error) => x.message).join(" ");
      assert.match(details, /SIGTERM.*not accepted.*SIGKILL.*not accepted/);
      assert.match(details, /signal emitted error/);
      return true;
    });
  });
  it("does not accept late success when event-loop delay passes the request deadline", async () => {
    const child = fake(16), pending = run(child); await new Promise(r => setImmediate(r));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    child.stdout.write('{}'); child.emit("exit", 0, null); child.emit("close", 0, null);
    await assert.rejects(pending, (e: any) => { assert.equal(e.category, "deadline"); assert.equal(e.root, "exited"); return true; });
  });
  it("handles duplicate exit and close without changing successful result", async () => {
    const child = fake(14), pending = run(child); await new Promise(r => setImmediate(r));
    child.stdout.write('{"ok":true}'); child.emit("exit", 0, null); child.emit("exit", 1, null); child.emit("close", 0, null);
    assert.deepEqual(await pending, { data: { ok: true }, root: "exited" });
    child.emit("close", 1, null); child.emit("error", new Error("late"));
    assert.equal(child.listenerCount("exit"), 0); assert.equal(child.listenerCount("close"), 0);
  });
});

describe("owned Rex server guarded idle-stop client", () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const child = new EventEmitter() as any;
    child.pid = 42; child.stdout = new PassThrough(); child.unref = () => {}; child.kill = () => true;
    const calls: any[] = [];
    const abort = new AbortController();
    const options = { executable: "/synthetic/client", endpoint: "unix:///synthetic/socket", env: { HOME: "/synthetic" }, clientTimeout: 1000, until: Date.now() + 2000, signal: abort.signal, stopSignal: new AbortController().signal, ...overrides };
    const launch = (...args: any[]) => { calls.push(args); return child; };
    return { child, calls, abort, options, launch };
  }
  async function request(f: ReturnType<typeof setup>) {
    const client = await import("./integration/rex-identity-client.ts");
    return (client as any).requestRexIdleStop(f.options, f.launch);
  }
  function reply(f: ReturnType<typeof setup>, output: string, code = 0, signal: string | null = null) {
    f.child.stdout.write(output); f.child.emit("exit", code, signal); f.child.emit("close", code, signal);
  }
  it("sends only the fixed guarded operation and accepts an empty object", async () => {
    const f = setup({ if_idle: false, method: "other", args: ["unsafe"] });
    const pending = request(f); await new Promise(r => setImmediate(r));
    assert.equal(f.calls.length, 1);
    const [exe, args, opts] = f.calls[0];
    assert.equal(exe, "/synthetic/client");
    assert.deepEqual(args.slice(0, 4), ["--server", "unix:///synthetic/socket", "--autostart=false", "--timeout"]);
    assert.match(args[4], /^[1-9][0-9]*ms$/); assert.ok(parseInt(args[4]) <= 1000);
    assert.deepEqual(args.slice(5), ["api", "call", "server.stop", '{"if_idle":true}']);
    assert.deepEqual(opts.env, { HOME: "/synthetic" });
    reply(f, "{}"); assert.deepEqual(await pending, { data: {}, root: "exited" });
  });
  for (const output of ['null', '[]', '{"extra":1}', '"text"', '{']) it(`rejects invalid stop acknowledgement ${output}`, async () => {
    const f = setup(), pending = request(f); await new Promise(r => setImmediate(r)); reply(f, output);
    await assert.rejects(pending, (e: any) => { assert.equal(e.category, "metadata"); assert.equal(e.root, "exited"); return true; });
  });
  it("does not launch after pre-cancellation or insufficient deadline", async () => {
    const a = setup(); a.abort.abort();
    await assert.rejects(request(a), (e: any) => e.category === "cancellation" && e.root === "not-started"); assert.equal(a.calls.length, 0);
    const b = setup({ until: Date.now() });
    await assert.rejects(request(b), (e: any) => e.category === "deadline" && e.root === "not-started"); assert.equal(b.calls.length, 0);
  });
  it("preserves cancellation after dispatch without implying remote rollback", async () => {
    const f = setup(), pending = request(f); await new Promise(r => setImmediate(r));
    assert.equal(f.calls.length, 1); f.abort.abort(); f.child.emit("exit", null, "SIGTERM");
    await assert.rejects(pending, (e: any) => e.category === "cancellation" && e.root === "exited");
    assert.equal(getEventListeners(f.abort.signal, "abort").length, 0);
  });
  for (const [code, signal] of [[7, null], [null, "SIGTERM"]] as const) it(`reports safe unsuccessful stop exit ${code ?? signal}`, async () => {
    const f = setup(), pending = request(f); await new Promise(r => setImmediate(r));
    f.child.emit("exit", code, signal); f.child.emit("close", code, signal);
    await assert.rejects(pending, (e: any) => {
      assert.equal(e.category, "client"); assert.equal(e.root, "exited");
      assert.match(e.message, code === null ? /SIGTERM/ : /7/); return true;
    });
  });
});

describe("owned Rex anchor create client", () => {
  for (const path of ["sync", "async", "secondary"]) it(`does not leak create payload through ${path} client error causes`, async () => {
    const { requestRexAnchorCreate } = await import("./integration/rex-identity-client.ts");
    const marker = "PRIVATE_PAYLOAD_MARKER", options = { executable: "/synthetic/client", endpoint: "unix:///synthetic/socket", env: {}, clientTimeout: 1000, until: Date.now() + 2000, stopSignal: new AbortController().signal };
    const secret = Object.assign(new Error(marker), { spawnargs: [marker] });
    const child = new EventEmitter() as any; child.stdout = new PassThrough(); child.unref = () => {}; child.kill = () => { throw secret; };
    const abort = new AbortController();
    const pending = requestRexAnchorCreate({ ...options, signal: abort.signal }, { label: marker } as any, (() => { if (path === "sync") throw secret; return child; }) as any);
    if (path === "async") child.emit("error", secret);
    if (path === "secondary") { child.pid = 42; abort.abort(); child.emit("exit", null, "SIGTERM"); }
    await assert.rejects(pending, (e: any) => {
      assert.doesNotMatch(inspect(e, { showHidden: true, depth: null }), new RegExp(marker));
      assert.equal(e.root, path === "secondary" ? "exited" : "not-started"); return true;
    });
  });
  it("sends the literal method and private environment without exposing serialization errors", async () => {
    const { requestRexAnchorCreate } = await import("./integration/rex-identity-client.ts");
    const child = new EventEmitter() as any; child.pid = 42; child.stdout = new PassThrough(); child.unref = () => {}; child.kill = () => true;
    const calls: any[] = [], options = { executable: "/synthetic/client", endpoint: "unix:///synthetic/socket", env: { HOME: "/private" }, clientTimeout: 1000, until: Date.now() + 2000, stopSignal: new AbortController().signal };
    const payload = { label: "test", initial_windows: [] } as any;
    const pending = requestRexAnchorCreate(options, payload, ((...args: any[]) => { calls.push(args); return child; }) as any);
    assert.equal(calls.length, 1); assert.equal(calls[0][0], options.executable);
    assert.deepEqual(calls[0][1].slice(0, 4), ["--server", options.endpoint, "--autostart=false", "--timeout"]);
    assert.deepEqual(calls[0][1].slice(5), ["api", "call", "session.create", JSON.stringify(payload)]);
    assert.deepEqual(calls[0][2].env, options.env);
    child.stdout.write('{}'); child.emit("exit", 0, null); child.emit("close", 0, null); await pending;
    const circular: any = {}; circular.self = circular;
    await assert.rejects(requestRexAnchorCreate(options, circular, (() => { throw new Error("should not launch"); }) as any), (e: any) => e.root === "not-started" && /serialization failed/.test(e.message) && !e.cause);
  });
});

describe("owned Rex server", () => {
  const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
  async function fixture(badInterpreter = false, consumer = false) {
    const { prepareOwnedRexPlan, startOwnedRexServer: start } = await import("./integration/owned-rex.ts");
    let startCalled = false;
    const startOwnedRexServer: typeof start = (...args) => { startCalled = true; return start(...args); };
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rsv-"))), profile = join(root, "profile"), executable = join(root, "fake");
    mkdirSync(profile, { mode: 0o700 });
    const node = realpathSync(process.execPath);
    writeFileSync(executable, `#!${badInterpreter ? "/nonexistent-synthetic-interpreter" : node}\n` + `
const fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const a = process.argv.slice(2), value = flag => a[a.indexOf(flag)+1];
if (a[0] === 'server') {
  const state = value('--state-dir'), root = path.dirname(state), fixture = path.join(root,'fixture');
  const j = JSON.parse(fs.readFileSync(path.join(state,'journal.json'))), sock = value('--listen').slice(7);
  fs.writeFileSync(path.join(fixture,'server.json'), JSON.stringify({pid:process.pid,nonce:j.nonce,args:a,keys:Object.keys(process.env).sort()}));
  const mode = JSON.parse(fs.readFileSync(path.join(fixture,'mode.json')));
  if (mode.earlyExit) { fs.writeFileSync(path.join(fixture,'server-exit'),'exit'); process.exit(3); }
  process.on('SIGTERM', () => fs.writeFileSync(path.join(fixture,'server-signal'), 'signal'));
  process.umask(0o177); const s = net.createServer(); s.listen(sock);
  const timer = setInterval(() => {
    try { const v=JSON.parse(fs.readFileSync(path.join(fixture,'release.json'))); if(v.pid===process.pid && v.nonce===j.nonce) { clearInterval(timer); const m=JSON.parse(fs.readFileSync(path.join(fixture,'mode.json'))); s.close(() => { fs.writeFileSync(path.join(fixture,'server-exit'),'exit'); if(m.exitCode) process.exit(m.exitCode); }); } } catch(e) { if(e.code!=='ENOENT') throw e; }
  }, 10);
  setTimeout(() => { clearInterval(timer); s.close(); }, 15000).unref();
} else {
  const endpoint=value('--server'), state=path.dirname(endpoint.slice(7)), fixture=path.join(path.dirname(state),'fixture');
  const mode=JSON.parse(fs.readFileSync(path.join(fixture,'mode.json'))), server=JSON.parse(fs.readFileSync(path.join(fixture,'server.json')));
  fs.appendFileSync(path.join(fixture,'requests'),JSON.stringify({args:a,keys:Object.keys(process.env).sort(),pid:process.pid})+'\\n');
  if(mode.stall) { process.on('SIGTERM', () => { fs.writeFileSync(path.join(fixture,'client-term'),'term'); if(!mode.ignoreTerm) process.exit(0); }); setTimeout(()=>process.exit(0),10000); }
  else if(a[5] === 'api' && a[7] === 'session.create') {
    fs.writeFileSync(path.join(fixture,'create-journal.json'),fs.readFileSync(path.join(state,'journal.json')));
    fs.writeFileSync(path.join(fixture,'create-body.json'),a[8]);
    if (mode.createExit) fs.writeFileSync(path.join(fixture,'release.json'),JSON.stringify({pid:server.pid,nonce:server.nonce}));
    if (mode.createChangeIdentity) fs.writeFileSync(path.join(fixture,'mode.json'),JSON.stringify({host:'foreign'}));
    if (mode.createFailPersist) fs.writeFileSync(path.join(state,'journal.5.tmp'),'foreign',{mode:0o600});
    if (mode.createStall || mode.createExit) { process.on('SIGTERM', () => process.exit(0)); setTimeout(() => process.exit(0), 10000); }
    else if (mode.createMalformed) process.stdout.write('{');
    else if (mode.createTwo) process.stdout.write(JSON.stringify({session_id:'session-1',initial_windows:[{},{}]}));
    else process.stdout.write(JSON.stringify({session_id:'session-1',initial_windows:[{window_id:'window-1',block_ids:['block-1'],revision:1}]}));
  }
  else if(a[5] === 'api') {
    if (a[6] !== 'call' || a[7] !== 'server.stop' || a[8] !== '{"if_idle":true}') process.exit(4);
    if (mode.guardBarrier) {
      const workFile = path.join(fixture,'work.json');
      const work = () => JSON.parse(fs.readFileSync(workFile)).work;
      fs.writeFileSync(path.join(fixture,'guard-arrived'), work());
      const timer = setInterval(() => {
        if (!fs.existsSync(path.join(fixture,'guard-continue'))) return;
        clearInterval(timer);
        const current = work(); fs.writeFileSync(path.join(fixture,'guard-checked'), current);
        if (current !== 'idle') process.exit(5);
        fs.writeFileSync(path.join(fixture,'release.json'), JSON.stringify({pid:server.pid,nonce:server.nonce}));
        process.stdout.write('{}');
      }, 10);
    } else if (mode.busy) process.exit(5);
    else if (!mode.noExit && (!mode.idleStall || mode.exitNoAck)) fs.writeFileSync(path.join(fixture,'release.json'), JSON.stringify({pid:server.pid,nonce:server.nonce}));
    if (mode.guardBarrier) { /* barrier owns the response */ }
    else if (mode.idleStall) { process.on('SIGTERM', () => process.exit(0)); setTimeout(() => process.exit(0), 10000); }
    else if (mode.delayedAck) {
      const timer = setInterval(() => { if(fs.existsSync(path.join(fixture,'server-exit'))) { clearInterval(timer); process.stdout.write('{}'); } }, 10);
      setTimeout(() => { clearInterval(timer); process.exit(8); }, 3000).unref();
    } else process.stdout.write(mode.badAck ? '{' : '{}');
  }
  else if(mode.identitySecret && (mode.identitySecret === 'pre' || fs.existsSync(path.join(fixture,'create-body.json')))) process.stdout.write('SECRETX');
  else if(mode.malformed) process.stdout.write('{');
  else process.stdout.write(JSON.stringify({ endpoint: mode.endpoint || endpoint, pid: mode.pid || server.pid, instance_id: mode.instance || 'synthetic-instance', host_id: mode.host || 'synthetic-host', rex_version: mode.version || '0.1.0-preview.25', api_revision: 24 }));
}
`, { mode: 0o700 });
    const plan = prepareOwnedRexPlan({ contextRoot: join(root, "ctx"), runId: "fixture-run", profile, nodePath: node, nodeSha256: hash(node), clientPath: executable, clientSha256: hash(executable), timeoutMs: 1000, ...(consumer ? { anchorConsumer: { version: 1 as const, lifetimeMs: 1000 } } : {}) });
    writeFileSync(join(plan.fixture, "mode.json"), "{}");
    async function release(noSpawn = false, retain = false) {
      const server = join(plan.fixture, "server.json");
      if (startCalled && !noSpawn) {
        const until = Date.now() + 3000;
        while (!existsSync(server) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
        assert.equal(existsSync(server), true, `fixture launch outcome uncertain; retain ${root}`);
      }
      if (existsSync(server)) {
        const { pid, nonce } = JSON.parse(readFileSync(server, "utf8"));
        writeFileSync(join(plan.fixture, "release.json"), JSON.stringify({ pid, nonce }));
        const until = Date.now() + 3000;
        while (!existsSync(join(plan.fixture, "server-exit")) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
        assert.equal(existsSync(join(plan.fixture, "server-exit")), true, `fixture ownership uncertain; retain ${root}`);
        // Signal 0 is a liveness observation only for this nonce-bound fixture PID.
        const end = Date.now() + 3000; let exited = false;
        while (Date.now() < end) {
          try { process.kill(pid, 0); } catch (e: any) { if (e.code === "ESRCH") { exited = true; break; } throw e; }
          await new Promise(r => setTimeout(r, 10));
        }
        assert.equal(exited, true, `fixture process exit unconfirmed; retain ${root}`);
      }
      if (noSpawn) assert.equal(existsSync(server), false, `unexpected fixture receipt; retain ${root}`);
      if (!retain) rmSync(root, { recursive: true, force: true });
    }
    return { plan, startOwnedRexServer, release, root };
  }
  async function withSuccessfulFixture(f: Awaited<ReturnType<typeof fixture>>, run: () => Promise<void>) {
    let failure: unknown, failed = false;
    try { await run(); } catch (error) { failed = true; failure = error; }
    try { await f.release(false, failed); }
    catch (cleanup) {
      if (failed) throw new AggregateError([failure, cleanup], "Fixture test and teardown failed; retain context");
      throw cleanup;
    }
    if (failed) throw failure;
  }
  it("creates one historical anchor receipt after durable intent", async () => {
    const f = await fixture(false, true);
    await withSuccessfulFixture(f, async () => {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      const receipt = await c.createAnchorSession({ timeoutMs: 2500 });
      assert.deepEqual(receipt, { sessionId: "session-1", windowId: "window-1", blockId: "block-1", revision: 1 });
      assert.ok(Object.isFrozen(receipt));
      assert.deepEqual(JSON.parse(readFileSync(join(f.plan.fixture, "create-journal.json"), "utf8")).creation, { version: 1, phase: "intent" });
      assert.deepEqual(JSON.parse(readFileSync(f.plan.journal, "utf8")).creation, { version: 1, phase: "receipt", receipt });
      const { buildOwnedRexAnchorSessionRequest } = await import("./integration/owned-rex.ts");
      assert.deepEqual(JSON.parse(readFileSync(join(f.plan.fixture, "create-body.json"), "utf8")), buildOwnedRexAnchorSessionRequest(f.plan));
      const before = readFileSync(join(f.plan.fixture, "requests"), "utf8");
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
      const after = readFileSync(join(f.plan.fixture, "requests"), "utf8"); assert.equal(after, before);
      const requests = after.trim().split("\n").map(x => JSON.parse(x));
      assert.equal(requests.filter(x => x.args[7] === "session.create").length, 1);
    });
  });
  it("rejects legacy anchor creation without poisoning inspect or close", async () => {
    const f = await fixture();
    await withSuccessfulFixture(f, async () => {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }), /legacy plans are unsupported/);
      await c.inspect({ timeoutMs: 2500 }); await c.close({ timeoutMs: 2500 });
      assert.doesNotMatch(readFileSync(join(f.plan.fixture, "requests"), "utf8"), /session.create/);
    });
  });
  for (const mode of ["createMalformed", "createTwo", "createExit"]) it(`retains uncertain anchor creation on ${mode}`, async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ [mode]: true }));
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.deepEqual(record.creation, { version: 1, phase: "intent" });
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      assert.equal(calls.filter(x => x.args[7] === "session.create").length, 1);
    } finally { await f.release(false, true); }
  });
  it("retains uncertain anchor creation after the fake method has stalled past the deadline", async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ createStall: true }));
      // The budget includes hashing and process startup. Observe the fake method's
      // marker separately: intent alone does not show that the fake CLI reached it.
      const pending = c.createAnchorSession({ timeoutMs: 8000 });
      const outcome = pending.then(() => ({ success: true, error: undefined }), error => ({ success: false, error }));
      const marker = join(f.plan.fixture, "create-body.json"), until = Date.now() + 6000;
      while (!existsSync(marker) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
      assert.ok(existsSync(marker), "fake CLI did not reach session.create before observation deadline");
      const result = await outcome;
      assert.equal(result.success, false); assert.equal(result.error.cause.category, "deadline");
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.deepEqual(record.creation, { version: 1, phase: "intent" });
      const before = readFileSync(join(f.plan.fixture, "requests"), "utf8");
      assert.equal(before.trim().split("\n").map(s => JSON.parse(s)).filter(x => x.args[7] === "session.create").length, 1);
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
      assert.equal(readFileSync(join(f.plan.fixture, "requests"), "utf8"), before);
    } finally { await f.release(false, true); }
  });
  for (const changed of ["claim", "journal", "socket", "identity", "pins"]) it(`blocks anchor creation on replaced ${changed}`, async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      if (changed === "claim") writeFileSync(join(f.plan.state, "start.lock"), "foreign");
      if (changed === "journal") writeFileSync(f.plan.journal, "foreign");
      if (changed === "socket") { unlinkSync(f.plan.socket); writeFileSync(f.plan.socket, "foreign"); }
      if (changed === "identity") writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ host: "foreign" }));
      if (changed === "pins") writeFileSync(f.plan.config, "foreign", { mode: 0o600 });
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
      assert.doesNotMatch(readFileSync(join(f.plan.fixture, "requests"), "utf8"), /session.create/);
    } finally { await f.release(false, true); }
  });
  for (const stage of ["pre", "post"]) it(`does not retain malformed identity output in ${stage}-create failure`, async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ identitySecret: stage }));
      const check = (e: any) => { assert.doesNotMatch(inspect(e, { showHidden: true, depth: null }), /SECRETX/); return true; };
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }), check);
      await assert.rejects(c.inspect({ timeoutMs: 2500 }), check);
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.failure.category, "metadata");
      assert.equal(Boolean(record.creation), stage === "post");
    } finally { await f.release(false, true); }
  });
  for (const mode of ["createChangeIdentity", "createFailPersist"]) it(`never fulfills anchor creation on ${mode}`, async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ [mode]: true }));
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
      const saved = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(saved.phase, "unknown"); assert.equal(saved.failure.operation, "create");
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
    } finally { await f.release(false, true); }
  });
  it("does not dispatch anchor creation if intent persistence fails", async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.state, "journal.4.tmp"), "foreign", { mode: 0o600 });
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }));
      assert.doesNotMatch(readFileSync(join(f.plan.fixture, "requests"), "utf8"), /session.create/);
      const saved = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(saved.phase, "unknown"); assert.equal(saved.creation.phase, "intent");
    } finally { await f.release(false, true); }
  });
  it("does not dispatch anchor creation after pre-cancellation", async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      const abort = new AbortController(); abort.abort();
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500, signal: abort.signal }));
      assert.doesNotMatch(readFileSync(join(f.plan.fixture, "requests"), "utf8"), /session.create/);
    } finally { await f.release(false, true); }
  });
  it("rejects overlapping operations and preserves cancelled create intent", async () => {
    const f = await fixture(false, true);
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ createStall: true }));
      const abort = new AbortController(), pending = c.createAnchorSession({ timeoutMs: 2500, signal: abort.signal });
      const marker = join(f.plan.fixture, "create-body.json"), until = Date.now() + 1800;
      while (!existsSync(marker) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
      assert.ok(existsSync(marker));
      await assert.rejects(c.inspect({ timeoutMs: 2500 }), /already in progress/);
      await assert.rejects(c.close({ timeoutMs: 2500 }), /already in progress/);
      await assert.rejects(c.createAnchorSession({ timeoutMs: 2500 }), /already in progress/);
      abort.abort(); await assert.rejects(pending);
      const saved = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(saved.phase, "unknown"); assert.equal(saved.creation.phase, "intent");
    } finally { await f.release(false, true); }
  });
  it("retains successful-close evidence when a later assertion fails", async () => {
    const f = await fixture();
    const injected = new Error("injected assertion failure");
    await assert.rejects(withSuccessfulFixture(f, async () => {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      await c.close({ timeoutMs: 2500 });
      throw injected;
    }), (e: any) => { assert.strictEqual(e, injected); return true; });
    assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "closed");
    assert.match(readFileSync(join(f.plan.fixture, "requests"), "utf8"), /server.stop/);
    assert.equal(existsSync(join(f.plan.fixture, "server-exit")), true);
  });
  for (const work of ["session", "pending-creation", "pending-closure", "other-client"]) it(`refuses guarded close when ${work} appears after preflight`, async () => {
    const f = await fixture();
    const abort = new AbortController(); let pending: Promise<unknown> | undefined;
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      const state = join(f.plan.fixture, "work.json"), arrived = join(f.plan.fixture, "guard-arrived"), checked = join(f.plan.fixture, "guard-checked");
      writeFileSync(state, JSON.stringify({ work: "idle" }));
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ guardBarrier: true }));
      pending = c.close({ timeoutMs: 4000, signal: abort.signal });
      // Attach a handler immediately, even if a barrier assertion fails.
      pending.catch(() => {});
      const until = Date.now() + 2500;
      while (!existsSync(arrived) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
      assert.equal(readFileSync(arrived, "utf8"), "idle");
      const before = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s).args.slice(5));
      assert.deepEqual(before, [["whoami", "--json"], ["whoami", "--json"], ["api", "call", "server.stop", '{"if_idle":true}']]);
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "closing");
      writeFileSync(state, JSON.stringify({ work }));
      writeFileSync(join(f.plan.fixture, "guard-continue"), "continue");
      await assert.rejects(pending, (e: any) => {
        assert.equal(e.cause?.category, "client");
        assert.match(e.cause.message, /Idle-stop client exited unsuccessfully \(code 5, signal null\)/);
        assert.equal(e.cause.cause?.root, "exited"); return true;
      });
      assert.equal(readFileSync(checked, "utf8"), work);
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.failure.category, "client");
      assert.equal(record.clientRoot, "exited"); assert.equal(record.serverExit, undefined);
      await assert.rejects(c.close({ timeoutMs: 2500 }));
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      const stops = calls.filter((x: any) => x.args[5] === "api");
      assert.equal(stops.length, 1);
      assert.deepEqual(stops[0].args.slice(5), ["api", "call", "server.stop", '{"if_idle":true}']);
      assert.equal(existsSync(join(f.plan.fixture, "server-signal")), false);
    } finally { abort.abort(); if (pending) await pending.catch(() => {}); await f.release(false, true); }
  });
  it("closes only after guarded acknowledgement and observed original server exit", async () => {
    const f = await fixture();
    await withSuccessfulFixture(f, async () => {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      const result = await c.close({ timeoutMs: 2500 });
      assert.equal(result.serverExit.code, 0);
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "closed");
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      assert.deepEqual(calls.at(-1).args.slice(5), ["api", "call", "server.stop", '{"if_idle":true}']);
      assert.deepEqual(await c.close({ timeoutMs: 2500 }), result);
    });
  });
  it("ignores a duplicate root exit and late error after successful close", async () => {
    if (process.env.REX_TEST_DUPLICATE_EXIT !== "1") {
      execFileSync(process.execPath, ["--test", "--test-name-pattern=ignores a duplicate root exit", fileURLToPath(import.meta.url)], { env: { REX_TEST_DUPLICATE_EXIT: "1" }, timeout: 15000, stdio: "pipe" });
      return;
    }
    const { createRequire, syncBuiltinESMExports } = await import("node:module");
    const cp = createRequire(import.meta.url)("node:child_process"), originalSpawn = cp.spawn;
    cp.spawn = function(executable: string, args: string[], ...rest: any[]) {
      const child = originalSpawn.call(this, executable, args, ...rest);
      if (args?.[0] === "server" && args?.[1] === "run") child.once("exit", () => queueMicrotask(() => queueMicrotask(() => { child.emit("exit", 7, null); child.emit("error", new Error("synthetic late error")); })));
      return child;
    };
    syncBuiltinESMExports();
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      const result = await c.close({ timeoutMs: 2500 });
      await new Promise<void>(resolve => setImmediate(resolve));
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "closed"); assert.deepEqual(record.serverExit, { code: 0, signal: null });
      assert.strictEqual(await c.close({ timeoutMs: 2500 }), result);
    } finally { cp.spawn = originalSpawn; syncBuiltinESMExports(); await f.release(false, true); }
  });
  for (const mode of [{ busy: "session" }, { busy: "pending-session" }, { busy: "other-client" }, { noExit: true }, { badAck: true }]) it(`retains unknown guarded close ${JSON.stringify(mode)} without retry`, async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify(mode));
      // The deadline covers synchronous executable rehashes and identity preflight,
      // not just the stop RPC. These cases must reach the intended stop outcome.
      await assert.rejects(c.close({ timeoutMs: 4000 }), (e: any) => {
        const fault = e.cause;
        if (mode.busy) {
          assert.equal(fault?.category, "client");
          assert.match(fault.message, /Idle-stop client exited unsuccessfully \(code 5, signal null\)/);
          assert.equal(fault.cause?.root, "exited");
        } else if (mode.badAck) {
          assert.equal(fault?.category, "metadata");
          assert.match(fault.message, /Malformed idle-stop acknowledgement/);
          assert.equal(fault.cause?.root, "exited");
        } else {
          assert.equal(fault?.category, "deadline");
          assert.equal(fault.message, "Owned Rex server exit deadline exceeded");
        }
        return true;
      });
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown");
      assert.equal(record.failure.category, mode.busy ? "client" : mode.badAck ? "metadata" : "deadline");
      assert.equal(record.clientRoot, "exited");
      if (!mode.badAck) assert.equal(record.serverExit, undefined);
      await assert.rejects(c.close({ timeoutMs: 2500 }));
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      const stops = calls.filter((x: any) => x.args[5] === "api");
      assert.equal(stops.length, 1);
      assert.deepEqual(stops[0].args.slice(5), ["api", "call", "server.stop", '{"if_idle":true}']);
    } finally { await f.release(false, true); }
  });
  it("accepts an observed root exit before the acknowledgement arrives", async () => {
    const f = await fixture();
    await withSuccessfulFixture(f, async () => {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ delayedAck: true }));
      const result = await c.close({ timeoutMs: 2500 });
      assert.equal(result.serverExit.code, 0);
      await assert.rejects(c.inspect({ timeoutMs: 2500 }), /already closed/);
    });
  });
  it("does not treat a nonzero original server exit as closed", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ exitCode: 7 }));
      await assert.rejects(c.close({ timeoutMs: 2500 }));
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.serverExit.code, 7);
    } finally { await f.release(false, true); }
  });
  for (const seq of [4, 5]) it(`retains unknown when close journal write ${seq} collides`, async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.state, `journal.${seq}.tmp`), "foreign", { mode: 0o600 });
      await assert.rejects(c.close({ timeoutMs: 2500 }));
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "unknown");
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      assert.equal(calls.filter((x: any) => x.args[5] === "api").length, seq === 4 ? 0 : 1);
    } finally { await f.release(false, true); }
  });
  for (const changed of ["claim", "journal", "socket", "identity"]) it(`blocks close on replaced ${changed} before guarded dispatch`, async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      if (changed === "claim") writeFileSync(join(f.plan.state, "start.lock"), "foreign");
      if (changed === "journal") writeFileSync(f.plan.journal, "foreign");
      if (changed === "socket") { unlinkSync(f.plan.socket); writeFileSync(f.plan.socket, "foreign"); }
      if (changed === "identity") writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ host: "foreign" }));
      await assert.rejects(c.close({ timeoutMs: 2500 }));
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      assert.equal(calls.filter((x: any) => x.args[5] === "api").length, 0);
      await assert.rejects(c.close({ timeoutMs: 2500 }));
    } finally { await f.release(false, true); }
  });
  it("preserves both close-intent and unknown persistence failures", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      for (const seq of [4, 5]) writeFileSync(join(f.plan.state, `journal.${seq}.tmp`), "foreign", { mode: 0o600 });
      await assert.rejects(c.close({ timeoutMs: 2500 }), (e: any) => {
        assert.ok(e.cause instanceof AggregateError); assert.equal(e.cause.errors.length, 2);
        assert.equal(e.cause.errors[0].category, "persistence"); assert.equal(e.cause.errors[1].category, "persistence"); return true;
      });
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8"); assert.doesNotMatch(calls, /server.stop/);
    } finally { await f.release(false, true); }
  });
  it("records a late root exit without reversing unknown", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ noExit: true }));
      await assert.rejects(c.close({ timeoutMs: 1000 }));
      await f.release(false, true);
      const until = Date.now() + 2000; let record: any;
      do {
        record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
        if (record.serverExit) break;
        await new Promise(r => setTimeout(r, 10));
      } while (Date.now() < until);
      assert.equal(record.phase, "unknown"); assert.deepEqual(record.serverExit, { code: 0, signal: null });
      await assert.rejects(c.close({ timeoutMs: 2500 }));
    } finally { await f.release(false, true); }
  });
  it("retains an exit without acknowledgement and never retries", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ idleStall: true, exitNoAck: true }));
      await assert.rejects(c.close({ timeoutMs: 1200 }));
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.deepEqual(record.serverExit, { code: 0, signal: null });
      await assert.rejects(c.close({ timeoutMs: 2500 }));
    } finally { await f.release(false, true); }
  });
  it("cancels before dispatch without a guarded request", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      const abort = new AbortController(); abort.abort();
      await assert.rejects(c.close({ timeoutMs: 2500, signal: abort.signal }));
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "unknown");
      assert.doesNotMatch(readFileSync(join(f.plan.fixture, "requests"), "utf8"), /server.stop/);
    } finally { await f.release(false, true); }
  });
  it("serializes close with inspection and retains cancellation after dispatch", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ idleStall: true }));
      const abort = new AbortController();
      const pending = c.close({ timeoutMs: 2500, signal: abort.signal });
      const requests = join(f.plan.fixture, "requests"), until = Date.now() + 1800;
      while (Date.now() < until && !readFileSync(requests, "utf8").includes('server.stop')) await new Promise(r => setTimeout(r, 10));
      assert.match(readFileSync(requests, "utf8"), /server.stop/);
      await assert.rejects(c.inspect({ timeoutMs: 2500 }), /already in progress/);
      await assert.rejects(c.close({ timeoutMs: 2500 }), /already in progress/);
      abort.abort(); await assert.rejects(pending);
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "unknown");
    } finally { await f.release(false, true); }
  });
  it("retains a genuine foreground exit during close preflight without dispatch", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ stall: true }));
      const pending = c.close({ timeoutMs: 2500 });
      const requests = join(f.plan.fixture, "requests"), until = Date.now() + 1800;
      while (Date.now() < until && readFileSync(requests, "utf8").trim().split("\n").length < 2) await new Promise(r => setTimeout(r, 10));
      assert.equal(readFileSync(requests, "utf8").trim().split("\n").length, 2);
      const { pid, nonce } = JSON.parse(readFileSync(join(f.plan.fixture, "server.json"), "utf8"));
      writeFileSync(join(f.plan.fixture, "release.json"), JSON.stringify({ pid, nonce }));
      await assert.rejects(pending);
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.deepEqual(record.serverExit, { code: 0, signal: null });
      assert.equal(record.failure.category, "server-exit");
      assert.doesNotMatch(readFileSync(requests, "utf8"), /server.stop/);
      await assert.rejects(c.close({ timeoutMs: 2500 }));
    } finally { await f.release(false, true); }
  });
  for (const stage of ["identity verification", "closing intent", "final validation", "closed persistence"]) for (const kind of ["deadline", "cancellation"]) it(`rejects close ${kind} during ${stage}`, async () => {
    const caseId = `${kind}:${stage}`;
    if (process.env.REX_TEST_CLOSE_BOUNDARY !== caseId) {
      execFileSync(process.execPath, ["--test", `--test-name-pattern=rejects close ${kind} during ${stage}`, fileURLToPath(import.meta.url)], { env: { REX_TEST_CLOSE_BOUNDARY: caseId }, timeout: 15000, stdio: "pipe" });
      return;
    }
    const f = await fixture();
    const { createRequire, syncBuiltinESMExports } = await import("node:module");
    const fs = createRequire(import.meta.url)("node:fs");
    const originalRead = fs.readFileSync, originalRename = fs.renameSync, originalNow = Date.now;
    const abort = new AbortController(); let injected = false;
    const trigger = () => { injected = true; if (kind === "deadline") Date.now = () => originalNow() + 10000; else abort.abort(); };
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      fs.readFileSync = function(path: any, ...args: any[]) {
        const result = originalRead.call(this, path, ...args);
        if (!injected && path === join(f.plan.privateBin, ".routing.json")) {
          const requestPath = join(f.plan.fixture, "requests");
          const calls = originalRead(requestPath, "utf8").trim().split("\n").length;
          if ((stage === "identity verification" && calls === 2) || (stage === "final validation" && existsSync(join(f.plan.fixture, "server-exit")))) trigger();
        }
        return result;
      };
      fs.renameSync = function(from: any, to: any) {
        const result = originalRename.call(this, from, to);
        if (!injected && to === f.plan.journal) {
          const phase = JSON.parse(originalRead(to, "utf8")).phase;
          if ((stage === "closing intent" && phase === "closing") || (stage === "closed persistence" && phase === "closed")) trigger();
        }
        return result;
      };
      syncBuiltinESMExports();
      await assert.rejects(c.close({ timeoutMs: 2500, signal: abort.signal }), (e: any) => {
        const text = (x: any): string => !x ? "" : `${x.message} ${text(x.cause)} ${(x.errors || []).map(text).join(" ")}`;
        assert.match(text(e), kind === "deadline" ? /deadline/i : /cancel/i); return true;
      });
      assert.equal(injected, true);
      const record = JSON.parse(originalRead(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.failure.category, kind);
      const calls = originalRead(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map((s: string) => JSON.parse(s));
      const afterDispatch = stage === "final validation" || stage === "closed persistence";
      assert.equal(calls.filter((x: any) => x.args[5] === "api").length, afterDispatch ? 1 : 0);
      if (afterDispatch) assert.deepEqual(record.serverExit, { code: 0, signal: null });
      await assert.rejects(c.close({ timeoutMs: 2500 }));
    } finally {
      fs.readFileSync = originalRead; fs.renameSync = originalRename; syncBuiltinESMExports(); Date.now = originalNow;
      await f.release(false, true);
    }
  });
  for (const stage of ["final synchronous verification", "ready persistence"]) it(`rejects a deadline crossed during ${stage}`, async () => {
    if (process.env.REX_TEST_FINAL_CLOCK !== stage) {
      execFileSync(process.execPath, ["--test", `--test-name-pattern=rejects a deadline crossed during ${stage}`, fileURLToPath(import.meta.url)], { env: { REX_TEST_FINAL_CLOCK: stage }, timeout: 15000, stdio: "pipe" });
      return;
    }
    const f = await fixture();
    const { createRequire, syncBuiltinESMExports } = await import("node:module");
    const fs = createRequire(import.meta.url)("node:fs");
    const originalRead = fs.readFileSync, originalRename = fs.renameSync, originalNow = Date.now;
    let advanced = false;
    try {
      fs.readFileSync = function(path: any, ...args: any[]) {
        const result = originalRead.call(this, path, ...args);
        if (stage === "final synchronous verification" && !advanced && path === join(f.plan.privateBin, ".routing.json") && existsSync(join(f.plan.fixture, "requests"))) {
          advanced = true; Date.now = () => originalNow() + 10000;
        }
        return result;
      };
      fs.renameSync = function(from: any, to: any) {
        const result = originalRename.call(this, from, to);
        if (stage === "ready persistence" && !advanced && to === f.plan.journal && JSON.parse(originalRead(to, "utf8")).phase === "server-ready") {
          advanced = true; Date.now = () => originalNow() + 10000;
        }
        return result;
      };
      syncBuiltinESMExports();
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2500 }), (e: any) => {
        const text = (x: any): string => !x ? "" : `${x.message} ${text(x.cause)} ${(x.errors || []).map(text).join(" ")}`;
        assert.match(text(e), /deadline/i); return true;
      });
      assert.equal(advanced, true);
      const record = JSON.parse(originalRead(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.failure.category, "deadline");
      assert.equal(readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").length, 1);
    } finally {
      fs.readFileSync = originalRead; fs.renameSync = originalRename; syncBuiltinESMExports(); Date.now = originalNow;
      await f.release();
    }
  });
  it("starts exactly one foreground server and pins direct-client identity", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      assert.equal(Object.isFrozen(c.identity), true);
      assert.deepEqual(await c.inspect({ timeoutMs: 2500 }), c.identity);
      const server = JSON.parse(readFileSync(join(f.plan.fixture, "server.json"), "utf8"));
      assert.deepEqual(server.args, f.plan.foreground.args);
      assert.deepEqual(server.keys.filter((k: string) => k !== "__CF_USER_TEXT_ENCODING"), Object.keys(f.plan.environment).sort());
      const calls = readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      assert.equal(calls.length, 2);
      for (const call of calls) {
        assert.deepEqual(call.args.slice(0,4), ["--server", `unix://${f.plan.socket}`, "--autostart=false", "--timeout"]);
        assert.match(call.args[4], /^[1-9][0-9]*ms$/); assert.ok(parseInt(call.args[4]) <= 1000);
        assert.deepEqual(call.args.slice(5), ["whoami", "--json"]);
        assert.deepEqual(call.keys.filter((k: string) => k !== "__CF_USER_TEXT_ENCODING"), Object.keys(f.plan.environment).sort());
      }
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "server-ready");
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2500 }));
      assert.equal(existsSync(join(f.plan.fixture, "server-signal")), false);
    } finally { await f.release(); }
  });
  for (const mode of [{ malformed: true }, { pid: 1 }, { endpoint: "unix:///wrong" }, { version: "unsupported" }]) it(`fails closed on ${JSON.stringify(mode)}`, async () => {
    const f = await fixture();
    try {
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify(mode));
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2500 }));
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "unknown");
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2500 }));
      assert.equal(readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").length, 1);
    } finally { await f.release(); }
  });
  for (const mode of [{ host: "other-host" }, { instance: "other-instance" }]) it(`rejects identity drift ${JSON.stringify(mode)} and retains unknown without retry`, async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify(mode));
      await assert.rejects(c.inspect({ timeoutMs: 2500 }));
      await assert.rejects(c.inspect({ timeoutMs: 2500 }));
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "unknown");
      assert.equal(readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").length, 2);
    } finally { await f.release(); }
  });
  for (const artifact of ["socket", "ready", "release", "claim"] as const) it(`rejects preexisting ${artifact} before foreground spawn`, async () => {
    const f = await fixture();
    try {
      const path = artifact === "socket" ? f.plan.socket : artifact === "ready" ? f.plan.anchor.ready : artifact === "release" ? f.plan.anchor.release : join(f.plan.state, "start.lock");
      writeFileSync(path, "foreign", { mode: 0o600 });
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }));
      assert.equal(readFileSync(path, "utf8"), "foreign");
      assert.equal(existsSync(join(f.plan.fixture, "server.json")), false);
      assert.equal(existsSync(join(f.plan.fixture, "requests")), false);
      if (artifact !== "claim") assert.equal(existsSync(join(f.plan.state, "start.lock")), false);
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "prepared");
    } finally { await f.release(true); }
  });
  it("rejects pre-cancellation and changed prepared configuration before claiming", async () => {
    const f = await fixture();
    try {
      const abort = new AbortController(); abort.abort();
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000, signal: abort.signal }));
      assert.equal(existsSync(join(f.plan.state, "start.lock")), false);
      writeFileSync(f.plan.config, "changed");
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }));
      assert.equal(existsSync(join(f.plan.state, "start.lock")), false);
      assert.equal(existsSync(join(f.plan.fixture, "server.json")), false);
    } finally { await f.release(true); }
  });
  it("rejects forged plans and changed routing manifest before spawn", async () => {
    const f = await fixture();
    try {
      await assert.rejects(f.startOwnedRexServer(Object.freeze({ ...f.plan }), { timeoutMs: 2000 }));
      appendFileSync(join(f.plan.privateBin, ".routing.json"), " ");
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }));
      assert.equal(existsSync(join(f.plan.state, "start.lock")), false);
    } finally { await f.release(true); }
  });
  it("records asynchronous foreground spawn failure without inventing an exit or retrying", async () => {
    const f = await fixture(true);
    try {
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }), (e: any) => {
        assert.match(e.message, /fixture-run/); assert.ok(e.message.includes(f.plan.contextRoot));
        const text = (x: any): string => !x ? "" : `${x.message} ${text(x.cause)} ${(x.errors || []).map(text).join(" ")}`;
        assert.match(text(e), /Foreground spawn failed/); assert.match(text(e), /ENOENT/); return true;
      });
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.deepEqual(record.failure, { category: "server-exit", operation: "start" });
      assert.equal("serverPid" in record, false); assert.equal("serverExit" in record, false);
      assert.equal(existsSync(join(f.plan.fixture, "requests")), false);
      assert.equal(existsSync(join(f.plan.fixture, "server.json")), false);
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }));
    } finally { await f.release(true, true); }
  });
  for (const both of [false, true]) it(`retains pre-spawn journal collision${both ? " and failed unknown persistence" : ""}`, async () => {
    const f = await fixture();
    try {
      const before = readFileSync(f.plan.journal, "utf8"), first = join(f.plan.state, "journal.1.tmp"), second = join(f.plan.state, "journal.2.tmp");
      writeFileSync(first, "foreign-first", { mode: 0o600 });
      if (both) writeFileSync(second, "foreign-second", { mode: 0o600 });
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }), (e: any) => {
        assert.match(e.message, /fixture-run/); assert.ok(e.message.includes(f.plan.contextRoot));
        if (both) {
          assert.ok(e.cause instanceof AggregateError); assert.equal(e.cause.errors.length, 2);
          for (const error of e.cause.errors) { assert.equal(error.category, "persistence"); assert.equal(error.cause.code, "EEXIST"); }
        } else { assert.equal(e.cause.category, "persistence"); assert.equal(e.cause.cause.code, "EEXIST"); }
        return true;
      });
      assert.equal(readFileSync(first, "utf8"), "foreign-first");
      if (both) { assert.equal(readFileSync(second, "utf8"), "foreign-second"); assert.equal(readFileSync(f.plan.journal, "utf8"), before); }
      else { const record = JSON.parse(readFileSync(f.plan.journal, "utf8")); assert.equal(record.phase, "unknown"); assert.deepEqual(record.failure, { category: "persistence", operation: "start" }); }
      assert.equal(readFileSync(join(f.plan.state, "start.lock"), "utf8"), f.plan.nonce);
      assert.equal(existsSync(join(f.plan.fixture, "server.json")), false); assert.equal(existsSync(join(f.plan.fixture, "requests")), false);
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }));
    } finally { await f.release(true, true); }
  });
  it("retains the directly spawned root when post-spawn journal persistence collides", async () => {
    const f = await fixture();
    try {
      const collision = join(f.plan.state, "journal.2.tmp"); writeFileSync(collision, "foreign-second", { mode: 0o600 });
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }), (e: any) => {
        assert.match(e.message, /fixture-run/); assert.ok(e.message.includes(f.plan.contextRoot));
        assert.equal(e.cause.category, "persistence"); assert.equal(e.cause.cause.code, "EEXIST"); return true;
      });
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.deepEqual(record.failure, { category: "persistence", operation: "start" });
      assert.ok(Number.isInteger(record.serverPid) && record.serverPid > 0); assert.equal("serverExit" in record, false);
      assert.equal(readFileSync(collision, "utf8"), "foreign-second");
      assert.equal(readFileSync(join(f.plan.state, "start.lock"), "utf8"), f.plan.nonce);
      assert.equal(existsSync(join(f.plan.fixture, "requests")), false);
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }));
      const end = Date.now() + 3000, receipt = join(f.plan.fixture, "server.json");
      while (!existsSync(receipt) && Date.now() < end) await new Promise(r => setTimeout(r, 10));
      assert.equal(existsSync(receipt), true, `fixture launch uncertain; retain ${f.root}`);
      const server = JSON.parse(readFileSync(receipt, "utf8")); assert.equal(server.pid, record.serverPid); assert.equal(server.nonce, f.plan.nonce);
      assert.equal(existsSync(join(f.plan.fixture, "server-signal")), false);
    } finally { await f.release(false, true); }
  });
  it("cancels startup client and rejects a concurrent start without another launch", async () => {
    const f = await fixture();
    try {
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ stall: true }));
      const abort = new AbortController(), first = f.startOwnedRexServer(f.plan, { timeoutMs: 2500, signal: abort.signal });
      const requests = join(f.plan.fixture, "requests"), end = Date.now() + 1500;
      while (!existsSync(requests) && Date.now() < end) await new Promise(r => setTimeout(r, 10));
      assert.equal(existsSync(requests), true);
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2500 }));
      abort.abort(); await assert.rejects(first);
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.clientRoot, "exited");
      assert.equal(readFileSync(requests, "utf8").trim().split("\n").length, 1);
      assert.equal(existsSync(join(f.plan.fixture, "server-signal")), false);
    } finally { await f.release(); }
  });
  it("preserves server-exit and client-cancellation causes when exit interrupts a client", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ stall: true }));
      const pending = c.inspect({ timeoutMs: 2500 });
      const requests = join(f.plan.fixture, "requests"), end = Date.now() + 1500;
      while (readFileSync(requests, "utf8").trim().split("\n").length < 2 && Date.now() < end) await new Promise(r => setTimeout(r, 10));
      assert.equal(readFileSync(requests, "utf8").trim().split("\n").length, 2);
      const { pid, nonce } = JSON.parse(readFileSync(join(f.plan.fixture, "server.json"), "utf8"));
      writeFileSync(join(f.plan.fixture, "release.json"), JSON.stringify({ pid, nonce }));
      await assert.rejects(pending, (e: any) => {
        const text = (x: any): string => !x ? "" : `${x.message} ${text(x.cause)} ${(x.errors || []).map(text).join(" ")}`;
        assert.match(text(e), /Foreground server exited unexpectedly/);
        assert.match(text(e), /Metadata request cancelled/);
        return true;
      });
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.clientRoot, "exited");
    } finally { await f.release(); }
  });
  it("rejects replacement of the pinned socket before another request", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      unlinkSync(f.plan.socket); writeFileSync(f.plan.socket, "foreign");
      await assert.rejects(c.inspect({ timeoutMs: 2500 }));
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "unknown");
      assert.equal(readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").length, 1);
    } finally { await f.release(); }
  });
  it("preserves unexpected foreground exit as unknown", async () => {
    const f = await fixture();
    try {
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ earlyExit: true }));
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 2000 }));
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.serverExit.code, 3);
    } finally { await f.release(); }
  });
  it("serializes inspections and aborts only its direct metadata client", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ stall: true }));
      const abort = new AbortController();
      const pending = c.inspect({ timeoutMs: 2500, signal: abort.signal });
      const requests = join(f.plan.fixture, "requests"), end = Date.now() + 1500;
      while (readFileSync(requests, "utf8").trim().split("\n").length < 2 && Date.now() < end) await new Promise(r => setTimeout(r, 10));
      assert.equal(readFileSync(requests, "utf8").trim().split("\n").length, 2);
      await assert.rejects(c.inspect({ timeoutMs: 2500 }), /already in progress/);
      abort.abort(); await assert.rejects(pending);
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.clientRoot, "exited");
      assert.equal(existsSync(join(f.plan.fixture, "server-signal")), false);
      await assert.rejects(c.inspect({ timeoutMs: 2500 }));
    } finally { await f.release(); }
  });
  it("detects journal replacement and retains the replacement without another request", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      const previous = readFileSync(f.plan.journal);
      renameSync(f.plan.journal, join(f.plan.state, "old-journal"));
      writeFileSync(f.plan.journal, previous, { mode: 0o600 });
      await assert.rejects(c.inspect({ timeoutMs: 2500 }));
      assert.deepEqual(readFileSync(f.plan.journal), previous);
      assert.equal(readFileSync(join(f.plan.fixture, "requests"), "utf8").trim().split("\n").length, 1);
      await assert.rejects(c.inspect({ timeoutMs: 2500 }));
    } finally { await f.release(); }
  });
  it("records claim drift and retains a journal-persistence failure", async () => {
    const f = await fixture();
    try {
      const c = await f.startOwnedRexServer(f.plan, { timeoutMs: 2500 });
      writeFileSync(join(f.plan.state, "start.lock"), "foreign");
      await assert.rejects(c.inspect({ timeoutMs: 2500 }), e => {
        let current: any = e; let aggregate = false;
        while (current) { if (current instanceof AggregateError) { aggregate = true; break; } current = current.cause; }
        assert.equal(aggregate, true); return true;
      });
      assert.equal(JSON.parse(readFileSync(f.plan.journal, "utf8")).phase, "server-ready");
      await assert.rejects(c.inspect({ timeoutMs: 2500 }));
    } finally { await f.release(); }
  });
  it("bounds a stalled direct client and never signals the server", async () => {
    const f = await fixture();
    try {
      writeFileSync(join(f.plan.fixture, "mode.json"), JSON.stringify({ stall: true, ignoreTerm: true }));
      await assert.rejects(f.startOwnedRexServer(f.plan, { timeoutMs: 1200 }));
      const record = JSON.parse(readFileSync(f.plan.journal, "utf8"));
      assert.equal(record.phase, "unknown"); assert.equal(record.clientRoot, "exited");
      assert.equal(existsSync(join(f.plan.fixture, "client-term")), true);
      assert.equal(existsSync(join(f.plan.fixture, "server-signal")), false);
    } finally { await f.release(); }
  });
});

describe("owned Rex preparation", () => {
  const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
  function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rexprep-")));
    const profile = join(root, "profile"), executable = join(root, "fake"), sentinel = join(root, "executed");
    mkdirSync(profile, { mode: 0o700 });
    writeFileSync(executable, `#!/bin/sh\nprintf executed > '${sentinel}'\n`, { mode: 0o700 });
    const options = { contextRoot: join(root, "ctx"), runId: "run-1", profile, nodePath: executable, nodeSha256: hash(executable), clientPath: executable, clientSha256: hash(executable), timeoutMs: 1000 };
    return { root, profile, executable, sentinel, options };
  }
  it("creates a frozen inert private foreground plan and pinned anchor", async () => {
    const { prepareOwnedRexPlan } = await import("./integration/owned-rex.ts");
    const f = fixture();
    try {
      const p = prepareOwnedRexPlan(f.options);
      assert.equal(existsSync(f.sentinel), false);
      assert.equal(p.foreground.executable, f.executable);
      assert.deepEqual(p.foreground.args, ["server", "run", "--listen", `unix://${p.socket}`, "--state-dir", p.state, "--config", p.config, "--restore=false", "--socket-mode", "0600", "--no-fs", "--tailscale=false", "--block-dir", p.blockDir, "--max-sessions", "2", "--max-blocks", "8", "--max-windows", "4", "--max-panes", "8"]);
      assert.equal(readFileSync(p.config, "utf8"), "");
      assert.deepEqual(readdirSync(p.blockDir), []);
      assert.equal(p.configSha256, hash(p.config));
      assert.equal(p.anchor.sha256, hash(p.anchor.script));
      assert.equal(p.anchor.sha256, hash(p.anchor.source));
      assert.deepEqual(JSON.parse(readFileSync(p.journal, "utf8")), { version: 1, phase: "prepared", runId: p.runId, nonce: p.nonce });
      assert.match(p.nonce, /^[a-f0-9]{32}$/);
      for (const path of [p.contextRoot, p.privateBin, p.home, p.fixture, p.state, p.blockDir]) assert.equal(statSync(path).mode & 0o777, 0o700);
      for (const path of [p.config, p.journal, p.anchor.script]) assert.equal(statSync(path).mode & 0o777, 0o600);
      for (const name of ["rex", "node", "bash", "sh"]) assert.equal(statSync(join(p.privateBin, name)).mode & 0o777, 0o700);
      const routing = JSON.parse(Buffer.from(JSON.parse(readFileSync(join(p.privateBin, ".routing.json"), "utf8")).config, "base64").toString());
      assert.equal(routing.backend, "rex"); assert.equal(routing.socket, p.socket); assert.equal(routing.timeoutMs, f.options.timeoutMs);
      assert.equal(routing.nodeSha256, f.options.nodeSha256); assert.equal(routing.clientSha256, f.options.clientSha256);
      assert.equal(p.environment.PATH, p.privateBin);
      assert.equal(p.environment.PI_CODING_AGENT_DIR, f.profile);
      assert.equal(Object.hasOwn(p.environment, "REX_BLOCK"), false);
      assert.equal(Object.hasOwn(p.environment, "REX_SERVER"), false);
      for (const obj of [p, p.foreground, p.foreground.args, p.environment, p.node, p.anchor]) assert.equal(Object.isFrozen(obj), true);
      assert.throws(() => prepareOwnedRexPlan(f.options), /exclusiv|retain/i);
      assert.equal(existsSync(f.sentinel), false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("rejects invalid paths, permissions, hashes and timeouts without executing", async () => {
    const { prepareOwnedRexPlan } = await import("./integration/owned-rex.ts");
    const f = fixture();
    try {
      const cases = [{ runId: "../bad" }, { contextRoot: "relative" }, { contextRoot: join(f.root, "x".repeat(100)) }, { profile: f.root }, { nodePath: "relative" }, { clientSha256: "bad" }, { timeoutMs: 0 }, { timeoutMs: 60001 }];
      cases.forEach((change, i) => assert.throws(() => prepareOwnedRexPlan({ ...f.options, contextRoot: join(f.root, `ctx${i}`), ...change })));
      const nested = join(f.profile, "ctx");
      assert.throws(() => prepareOwnedRexPlan({ ...f.options, contextRoot: nested }), /isolated/i);
      assert.equal(existsSync(f.sentinel), false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
    const g = fixture();
    try { chmodSync(g.root, 0o755); assert.throws(() => prepareOwnedRexPlan(g.options), /private|owned/i); assert.equal(existsSync(g.options.contextRoot), false); }
    finally { chmodSync(g.root, 0o700); rmSync(g.root, { recursive: true, force: true }); }
  });
  for (const missing of ["parent", "profile"] as const) it(`contextualizes missing ${missing} before creating anything`, async () => {
    const { prepareOwnedRexPlan } = await import("./integration/owned-rex.ts");
    const f = fixture();
    try {
      const options = missing === "parent" ? { ...f.options, contextRoot: join(f.root, "absent", "ctx") } : { ...f.options, profile: join(f.root, "private-secret-profile") };
      assert.throws(() => prepareOwnedRexPlan(options), e => {
        const error = e as Error & { cause?: NodeJS.ErrnoException };
        assert.match(error.message, new RegExp(missing === "parent" ? "validate context parent" : "validate profile"));
        assert.ok(error.message.includes(options.runId));
        assert.ok(error.message.includes(options.contextRoot));
        assert.match(error.message, /nothing created or modified/i);
        assert.doesNotMatch(error.message, /private-secret-profile/);
        assert.equal(error.cause?.code, "ENOENT");
        return true;
      });
      assert.equal(existsSync(options.contextRoot), false);
      assert.equal(existsSync(f.sentinel), false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("retains the preparing journal and refuses replay after partial setup failure", async () => {
    const { prepareOwnedRexPlan } = await import("./integration/owned-rex.ts");
    const f = fixture();
    try {
      assert.throws(() => prepareOwnedRexPlan({ ...f.options, clientSha256: "0".repeat(64) }), e => { assert.match(String(e), /prepare routing.*run-1.*retain partial context/i); assert.ok((e as Error).cause); return true; });
      const journal = join(f.options.contextRoot, "state", "journal.json");
      assert.equal(JSON.parse(readFileSync(journal, "utf8")).phase, "preparing");
      assert.throws(() => prepareOwnedRexPlan(f.options), /exclusiv|retain/i);
      assert.equal(existsSync(f.sentinel), false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});

describe("Rex metadata", () => {
  const identity = { endpoint: "unix:///synthetic/rex.sock", pid: 101, instance_id: "instance", host_id: "host", rex_version: "0.1.0-preview.25", api_revision: 24, principal: { kind: "local", transport: "unix", uid: 42 } };
  const expected = { endpoint: identity.endpoint, pid: 101, instance_id: "instance", host_id: "host" };
  const receipt = { session_id: "session", initial_windows: [{ window_id: "window", block_ids: ["block"], revision: 0 }] };
  const block = { block: { block_id: "block", window_id: "window", host_id: "host", creator_name: "com.superlogical.terminal", placement: "placed", label: "SECRET" }, api: { secret: "SECRET" } };
  it("validates the exact synthetic server identity and expectations", async () => {
    const { decodeRexIdentity } = await import("./integration/rex-metadata.ts");
    assert.deepEqual(decodeRexIdentity(identity, expected), expected);
    for (const changed of [{ pid: 0 }, { pid: Number.MAX_SAFE_INTEGER + 1 }, { api_revision: 25 }, { rex_version: "preview.26" }, { host_id: "other" }, { instance_id: "" }, { endpoint: "unix:///synthetic/../rex.sock" }])
      assert.throws(() => decodeRexIdentity({ ...identity, ...changed }, expected));
    for (const changed of [{ pid: -1 }, { host_id: "" }, { endpoint: "http://example" }, { instance_id: "x".repeat(1025) }])
      assert.throws(() => decodeRexIdentity(identity, { ...expected, ...changed }));
  });
  it("accepts a synthetic escaped-space endpoint only on an exact validated match", async () => {
    const { decodeRexIdentity } = await import("./integration/rex-metadata.ts");
    const endpoint = "unix:///synthetic/with%20space/rex.sock";
    assert.deepEqual(decodeRexIdentity({ ...identity, endpoint }, { ...expected, endpoint }), { ...expected, endpoint });
    assert.throws(() => decodeRexIdentity({ ...identity, endpoint }, expected));
    for (const bad of ["unix://host/path", "unix:///x?secret", "unix:///x#secret", "unix:///x%", "unix:///x%2G", "unix:///x%FF", "unix:///x%00", "unix:///x%0A", "unix:///x/%2e%2e/y", "unix:///x%2f..%2fy", "unix:////x", "unix:///x//y", "unix:///x/./y", "unix:///x\\\\y"]) {
      for (const side of ["actual", "expectation"]) {
        assert.throws(() => decodeRexIdentity({ ...identity, endpoint: side === "actual" ? bad : endpoint }, { ...expected, endpoint: side === "expectation" ? bad : endpoint }), e => { assert.doesNotMatch(String(e), /secret/); return true; });
      }
    }
    const trailing = "unix:///synthetic/rex.sock/";
    assert.throws(() => decodeRexIdentity({ ...identity, endpoint: trailing }, { ...expected, endpoint: trailing }));
    assert.throws(() => decodeRexIdentity({ ...identity, endpoint: trailing }, { ...expected, endpoint }), /endpoint/);
    assert.throws(() => decodeRexIdentity({ ...identity, endpoint }, { ...expected, endpoint: trailing }), /endpoint/);
    assert.throws(() => decodeRexIdentity({ ...identity, rex_version: "preview.25" }, expected));
  });
  it("requires one anchor and joins only exact placed terminal metadata", async () => {
    const { decodeRexReceipt, joinRexBlock } = await import("./integration/rex-metadata.ts");
    const anchor = decodeRexReceipt(receipt);
    assert.deepEqual(anchor, { sessionId: "session", windowId: "window", blockId: "block", revision: 0 });
    assert.deepEqual(joinRexBlock(block, anchor, "host"), { blockId: "block", windowId: "window", hostId: "host" });
    for (const value of [{}, { ...receipt, session_id: "" }, { ...receipt, initial_windows: null }, { ...receipt, initial_windows: [] }, { ...receipt, initial_windows: [...receipt.initial_windows, ...receipt.initial_windows] }, ...[[], ["block", "other"], [null]].map(block_ids => ({ ...receipt, initial_windows: [{ ...receipt.initial_windows[0], block_ids }] })), { ...receipt, initial_windows: [{ ...receipt.initial_windows[0], revision: -1 }] }, { ...receipt, initial_windows: [{ ...receipt.initial_windows[0], revision: Number.MAX_SAFE_INTEGER + 1 }] }]) assert.throws(() => decodeRexReceipt(value));
    for (const changed of [{ block_id: null }, { block_id: "other" }, { window_id: null }, { window_id: "other" }, { host_id: "other" }, { creator_name: "other" }, { placement: "detached" }]) assert.throws(() => joinRexBlock({ block: { ...block.block, ...changed } }, anchor, "host"));
    assert.throws(() => joinRexBlock(block, { ...anchor, blockId: "" }, "host"));
    assert.throws(() => joinRexBlock(block, anchor, ""));
  });
  it("reports only original child evidence and honest exit states", async () => {
    const { decodeRexProcess } = await import("./integration/rex-metadata.ts");
    const proc = { pid: 123, user_id: 42, name: "synthetic", cwd: "SECRET" };
    assert.deepEqual(decodeRexProcess({ last_exit: null, child: proc, home: "SECRET" }, 123), { state: "reported-running", childPid: 123 });
    for (const childField of [{}, { child: null }]) assert.deepEqual(decodeRexProcess({ last_exit: null, ...childField, foreground: proc, ancestors: [proc] }, 123), { state: "unknown" });
    for (const code of [0, 7, -1]) assert.deepEqual(decodeRexProcess({ last_exit: { exit_code: code, error: "SECRET" } }, 123), { state: "reported-exit", exitCode: code });
    assert.deepEqual(decodeRexProcess({ last_exit: { exit_code: 0 }, child: proc }, 123), { state: "reported-exit", exitCode: 0, childPid: 123 });
    for (const value of [{}, { last_exit: {} }, { last_exit: { exit_code: 1.5 } }, { last_exit: { exit_code: Number.MAX_SAFE_INTEGER + 1 } }, { last_exit: null, child: {} }, { last_exit: null, child: undefined }, { last_exit: null, child: { ...proc, pid: 124 } }, { last_exit: { exit_code: 0 }, child: { ...proc, pid: 124 } }]) assert.throws(() => decodeRexProcess(value, 123), e => { assert.doesNotMatch(String(e), /SECRET/); return true; });
    for (const pid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => decodeRexProcess({ last_exit: null }, pid));
  });
});

describe("owned tmux anchor control", () => {
  it("ignores stdin, rejects foreign release and exits only on its bound control", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "anchor-")));
    const run = "anchor-test", nonce = "0123456789abcdef0123456789abcdef";
    const ready = join(root, "anchor-ready.json"), release = join(root, "anchor-release.json"), invalid = join(root, "anchor-invalid.json");
    const waitFile = (file: string) => new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>; const watcher = watch(root, () => check());
      const done = (error?: Error) => { clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); };
      const check = () => { if (existsSync(file)) done(); };
      timer = setTimeout(() => done(new Error("Anchor fixture deadline")), 5000); check();
    });
    const child = spawn(process.execPath, [fileURLToPath(new URL("./integration/owned-tmux-anchor.mjs", import.meta.url)), root, run, nonce], { env: {}, stdio: ["pipe", "ignore", "ignore"] });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => { child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal })); });
    try {
      await waitFile(ready);
      const record = JSON.parse(readFileSync(ready, "utf8"));
      assert.deepEqual(record, { version: 1, runId: run, nonce, pid: child.pid });
      child.stdin!.write("exit\nexec bash\npartial");
      writeFileSync(release, JSON.stringify({ version: 1, runId: run, nonce: "foreign", pid: child.pid }), { flag: "wx", mode: 0o600 });
      await waitFile(invalid); assert.equal(child.exitCode, null);
      rmSync(release); writeFileSync(release, JSON.stringify({ version: 1, runId: run, nonce, pid: child.pid }), { flag: "wx", mode: 0o600 });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { assert.deepEqual(await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Anchor release deadline")), 5000); })]), { code: 0, signal: null }); }
      finally { if (timer) clearTimeout(timer); }
    } finally { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exited; } rmSync(root, { recursive: true, force: true }); }
  });
});

describe("owned tmux component B", () => {
  it("retains failures, never retries creation and blocks foreign-owner cleanup", async () => {
    for (const mode of ["foreign", "foreignpid", "client", "malformed", "badpane", "nosocket", "abort", "exit", "replace", "extra", "unexpected", "claim", "control", "journal", "missingpid", "foreignpane", "deadconflict", "badstatus"] as const) {
      const parent = realpathSync(mkdtempSync(join(tmpdir(), "of-")));
      const profile = join(parent, "profile"), client = join(parent, "fake"), ledger = join(parent, "ledger"), release = join(parent, "release"), ended = join(parent, "ended"), log = join(parent, "log"), replacement = join(parent, "replacement");
      mkdirSync(profile, { mode: 0o700 });
      const waitFile = (file: string) => new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>; const watcher = watch(parent, () => check());
        const done = (error?: Error) => { clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); };
        const check = () => { if (existsSync(file)) done(); };
        timer = setTimeout(() => done(new Error(`Fixture did not produce ${file}`)), 12000); check();
      });
      try {
        const script = `#!${process.execPath}\nconst fs=require('fs'); const format=(a,v)=>a[a.indexOf('-F')+1].replace(/#\{([^}]+)\}/g,(_,k)=>String(v[k]??'')).replace(/\t/g,'_'); const a=process.argv.slice(2), mode=${JSON.stringify(mode)}, ledger=${JSON.stringify(ledger)}, release=${JSON.stringify(release)}, ended=${JSON.stringify(ended)}, log=${JSON.stringify(log)}, replacement=${JSON.stringify(replacement)}; if(a[0]==='-D'){const socket=a[2], nonce=fs.readFileSync(a[4],'utf8').match(/@owned_nonce '([a-f0-9]+)'/)[1]; fs.writeFileSync(ledger,JSON.stringify({socket,nonce,pid:process.pid,created:false})); const finish=code=>{fs.writeFileSync(ended,'done');process.exit(code)}; if(mode==='exit') finish(8); if(mode!=='nosocket'&&mode!=='abort') fs.writeFileSync(socket,'socket'); const w=fs.watch(require('path').dirname(release),()=>{if(fs.existsSync(release)){w.close();finish(0)}}); if(fs.existsSync(release)){w.close();finish(0)}; setTimeout(()=>finish(9),10000); }else{const d=JSON.parse(fs.readFileSync(ledger)), cmd=a[3]; fs.appendFileSync(log,cmd+'\\n'); if(a[0]!=='-N'||a[1]!=='-S'||a[2]!==d.socket) process.exit(5); if(cmd==='show-options')console.log(mode==='foreign'||(mode==='replace'&&fs.existsSync(replacement))?'foreign':d.nonce); else if(cmd==='display-message')console.log(mode==='foreignpid'?d.pid+1:d.pid); else if(cmd==='new-session'){if(mode==='client'){console.error('FAKE_SECRET_DO_NOT_PERSIST');process.exit(7)} d.created=true;fs.writeFileSync(ledger,JSON.stringify(d));if(mode!=='malformed')fs.writeFileSync(require('path').join(a.at(-3),'anchor-ready.json'),JSON.stringify({version:1,runId:a.at(-2),nonce:a.at(-1),pid:1234}),{mode:0o600,flag:'wx'});console.log(mode==='malformed'?'lost': format(a,{socket_path:d.socket,pid:d.pid,session_id:'$1',window_id:'@1',pane_id:'%1',pane_pid:1234}));}else if(cmd==='list-panes'){console.log(mode==='badpane'?'invalid':format(a,{session_id:'$1',window_id:'@1',pane_id:mode==='foreignpane'?'%9':'%1',pane_pid:mode==='missingpid'?'':(fs.existsSync(require('path').join(require('path').dirname(d.socket),'anchor-release.json'))?(mode==='deadconflict'?4321:''):1234),pane_active:1,pane_width:200,pane_height:60,pane_dead:(mode==='deadconflict'||mode==='badstatus')&&fs.existsSync(require('path').join(require('path').dirname(d.socket),'anchor-release.json'))?1:0,pane_dead_status:mode==='badstatus'&&fs.existsSync(require('path').join(require('path').dirname(d.socket),'anchor-release.json'))?'bogus':'',pane_current_command:'node'}));if(mode==='extra'&&fs.existsSync(replacement))console.log(format(a,{session_id:'$1',window_id:'@1',pane_id:'%2',pane_pid:1235,pane_active:0,pane_width:100,pane_height:60,pane_dead:0,pane_current_command:'bash'})); }else process.exit(7);}\n`;
        writeFileSync(client, script, { mode: 0o700 });
        const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
        const plan = prepareOwnedTmuxPlan({ contextRoot: join(parent, "ctx"), runId: mode, profile, nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: client, clientSha256: hash(client), timeoutMs: 2000 });
        const controller = new AbortController();
        const starting = startOwnedTmuxContext(plan, { timeoutMs: mode === "nosocket" ? 300 : 5000, signal: controller.signal });
        if (mode === "abort") { await waitFile(ledger); controller.abort(); }
        if (mode === "replace" || mode === "extra" || mode === "claim" || mode === "control" || mode === "journal" || mode === "deadconflict" || mode === "badstatus") {
          const context = await starting;
          if (mode === "claim") writeFileSync(join(plan.state, "start.lock"), "foreign"); else if (mode === "journal") writeFileSync(plan.journal, "foreign"); else if (mode === "control") writeFileSync(plan.anchor.ready, "foreign"); else if (mode !== "deadconflict" && mode !== "badstatus") writeFileSync(replacement, "foreign");
          await assert.rejects(context.close(), (error: any) => { assert.match(String(error), /uncertain/i); assert.ok(String(error).includes(plan.runId)); assert.ok(String(error).includes(plan.contextRoot)); if (mode === "claim" || mode === "journal") { assert.ok(error.cause instanceof AggregateError); assert.equal(error.cause.errors.length, 2); assert.ok(error.cause.errors.every((e: unknown) => e instanceof Error)); } return true; });
          await assert.rejects(context.inspect(), /unknown/i);
        } else if (mode === "unexpected") {
          const context = await starting;
          const unknown = new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout>; const watcher = watch(plan.state, () => check());
            const done = (error?: Error) => { clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); };
            const check = () => { if (JSON.parse(readFileSync(plan.journal, "utf8")).phase === "unknown") done(); };
            timer = setTimeout(() => done(new Error("Unexpected exit not recorded")), 3000); check();
          });
          writeFileSync(release, "release"); await unknown;
          await assert.rejects(context.inspect(), /unknown/i);
        } else await assert.rejects(starting, error => { assert.match(String(error), /uncertain/i); assert.ok(String(error).includes(plan.runId)); assert.ok(String(error).includes(plan.contextRoot)); return true; });
        const journalText = readFileSync(plan.journal, "utf8");
        const journal = mode === "journal" ? null : JSON.parse(journalText);
        if (mode === "journal") assert.equal(journalText, "foreign");
        else assert.equal(journal.phase, mode === "claim" ? "ready" : "unknown");
        if (mode !== "claim" && mode !== "journal") {
          const categories: Record<string, string> = { foreign: "ownership", foreignpid: "ownership", client: "client", malformed: "metadata", badpane: "metadata", nosocket: "deadline", abort: "cancellation", exit: "server-exit", replace: "ownership", extra: "ownership", unexpected: "server-exit", control: "ownership", missingpid: "metadata", foreignpane: "ownership", deadconflict: "ownership", badstatus: "metadata" };
          assert.equal(journal.failure.category, categories[mode]);
          assert.match(journal.failure.operation, /^(start|verify-server|create-anchor|anchor-ready|close|idle)$/);
          assert.deepEqual(Object.keys(journal.failure).sort(), ["category", "operation"]);
          assert.equal(journalText.includes("FAKE_SECRET_DO_NOT_PERSIST"), false);
          if (mode === "client" || mode === "malformed") assert.equal(journal.failure.operation, "create-anchor");
        }
        if (["badpane", "replace", "extra", "claim", "control", "unexpected"].includes(mode)) {
          assert.deepEqual(journal.anchor, { session: "$1", window: "@1", pane: "%1", rootPid: 1234 });
          assert.equal(journal.serverPid, JSON.parse(readFileSync(ledger, "utf8")).pid);
        }
        if (mode === "unexpected") assert.deepEqual(journal.serverExit, { code: 0, signal: null });
        await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), /journal|phase|claimed/i);
        const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
        assert.equal(calls.filter(v => v === "new-session").length, ["client", "malformed", "badpane", "replace", "extra", "unexpected", "claim", "control", "journal", "missingpid", "foreignpane", "deadconflict", "badstatus"].includes(mode) ? 1 : 0);
        assert.equal(calls.includes("kill-session"), false);
        assert.equal(calls.includes("send-keys"), false);
        if (["replace", "extra", "claim", "control", "journal"].includes(mode)) assert.equal(existsSync(plan.anchor.release), false);
      } finally {
        writeFileSync(release, "release");
        if (existsSync(ledger) && !existsSync(ended)) await waitFile(ended);
        rmSync(parent, { recursive: true, force: true });
      }
    }
  });
  it("records spawn errors without retrying", async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "os-")));
    try {
      const profile = join(parent, "profile"), client = join(parent, "fake"); mkdirSync(profile, { mode: 0o700 });
      writeFileSync(client, "#!/no/such/interpreter\n", { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const plan = prepareOwnedTmuxPlan({ contextRoot: join(parent, "ctx"), runId: "spawn", profile, nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: client, clientSha256: hash(client), timeoutMs: 1000 });
      const config = readFileSync(plan.config, "utf8");
      writeFileSync(plan.config, `${config}# drift\n`);
      await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), /config fingerprint/i);
      assert.equal(JSON.parse(readFileSync(plan.journal, "utf8")).phase, "prepared");
      writeFileSync(plan.config, config);
      await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), /uncertain/i);
      assert.equal(JSON.parse(readFileSync(plan.journal, "utf8")).phase, "unknown");
      await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), /journal|phase|claimed/i);
    } finally { rmSync(parent, { recursive: true, force: true }); }
  });
  it("owns fake metadata and closes only the verified anchor", async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "ob-")));
    const ledger = join(parent, "ledger"), release = join(parent, "release"), ended = join(parent, "ended");
    const waitEnded = () => new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>; const watcher = watch(parent, () => check());
      const done = (error?: Error) => { clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); };
      const check = () => { if (existsSync(ended)) done(); };
      timer = setTimeout(() => done(new Error("Fixture exit not observed")), 16000); check();
    });
    try {
      const profile = join(parent, "profile"), client = join(parent, "fake");
      mkdirSync(profile, { mode: 0o700 });
      const script = `#!${process.execPath}\nconst fs=require('fs'); const path=require('path'); const format=(a,v)=>a[a.indexOf('-F')+1].replace(/#\{([^}]+)\}/g,(_,k)=>String(v[k]??'')).replace(/\t/g,'_'); const a=process.argv.slice(2); const ledger=${JSON.stringify(ledger)}, release=${JSON.stringify(release)}, ended=${JSON.stringify(ended)};\nif(a[0]==='-D'){ const socket=a[2], config=fs.readFileSync(a[4],'utf8'), nonce=config.match(/@owned_nonce '([a-f0-9]+)'/)[1]; fs.writeFileSync(ledger,JSON.stringify({pid:process.pid,nonce,socket,created:false,dead:false,input:'exec bash\\npartial'})); fs.writeFileSync(socket,'socket'); const finish=code=>{fs.writeFileSync(ended,'done');process.exit(code)}; const w=fs.watch(path.dirname(release),()=>{if(fs.existsSync(release)){w.close();finish(0)}}); if(fs.existsSync(release)){w.close();finish(0)} process.on('SIGTERM',()=>finish(0)); setTimeout(()=>finish(2),15000); } else { const d=JSON.parse(fs.readFileSync(ledger)); const cmd=a[3]; const save=()=>fs.writeFileSync(ledger,JSON.stringify(d)); if(a[0]!=='-N'||a[1]!=='-S'||a[2]!==d.socket) process.exit(5); if(cmd==='show-options') console.log(d.nonce); else if(cmd==='display-message') console.log(d.pid); else if(cmd==='new-session'){ if(d.created || a.at(-5)!==${JSON.stringify(realpathSync(process.execPath))} || a.at(-4)!==path.join(a.at(-3),'anchor.mjs')) process.exit(6); d.created=true; d.state=a.at(-3); d.run=a.at(-2); d.anchorNonce=a.at(-1); save(); fs.writeFileSync(path.join(d.state,'anchor-ready.json'),JSON.stringify({version:1,runId:d.run,nonce:d.anchorNonce,pid:1234}),{mode:0o600,flag:'wx'}); console.log(format(a,{socket_path:d.socket,pid:d.pid,session_id:'$1',window_id:'@1',pane_id:'%1',pane_pid:1234})); } else if(cmd==='list-panes'){ const release=path.join(d.state,'anchor-release.json'); if(fs.existsSync(release)){const value=JSON.parse(fs.readFileSync(release)); if(value.runId!==d.run||value.nonce!==d.anchorNonce||value.pid!==1234)process.exit(8);d.dead=true;save()} if(d.created) console.log(format(a,{session_id:'$1',window_id:'@1',pane_id:'%1',pane_pid:d.dead?'':1234,pane_active:1,pane_width:200,pane_height:60,pane_dead:d.dead?1:0,pane_dead_status:d.dead?0:'',pane_current_command:'bash'})); } else if(cmd==='send-keys'){ process.exit(9); } else if(cmd==='kill-session'){ d.created=false; save(); } else process.exit(7); }\n`;
      writeFileSync(client, script, { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const plan = prepareOwnedTmuxPlan({ contextRoot: join(parent, "ctx"), runId: "one", profile, nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: client, clientSha256: hash(client), timeoutMs: 2000 });
      const context = await startOwnedTmuxContext(plan, { timeoutMs: 5000 });
      const ready = JSON.parse(readFileSync(plan.journal, "utf8"));
      assert.equal(ready.serverPid, JSON.parse(readFileSync(ledger, "utf8")).pid);
      assert.deepEqual(ready.anchor, { session: "$1", window: "@1", pane: "%1", rootPid: 1234 });
      assert.equal(context.environment.TMUX_PANE, "%1");
      assert.equal(await context.attest("%1"), true);
      assert.deepEqual(await context.inspect(), { window: "@1", focus: "%1", anchor: "%1", sizes: [{ pane: "%1", width: 200, height: 60 }] });
      assert.deepEqual(await context.inspectProgram("%1"), { surface: "%1", state: "running" });
      await context.close();
      const closed = JSON.parse(readFileSync(plan.journal, "utf8"));
      assert.equal(closed.phase, "closed");
      assert.equal(closed.serverPid, ready.serverPid);
      assert.deepEqual(closed.anchor, ready.anchor);
      assert.deepEqual(closed.serverExit, { code: 0, signal: null });
      assert.equal(JSON.parse(readFileSync(ledger, "utf8")).input, "exec bash\npartial");
      await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), /journal|phase/i);
    } finally {
      writeFileSync(release, "release");
      if (existsSync(ledger) && !existsSync(ended)) await waitEnded();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("owned claim journal", () => {
  function fixture() {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "ocj-"))), journal = join(state, "journal.json"), lock = join(state, "start.lock");
    const initial = '{"version":1,"phase":"prepared"}', next = '{"version":1,"phase":"starting"}';
    writeFileSync(journal, initial, { mode: 0o600 });
    const open = () => openOwnedClaimJournal({ state, journal, nonce: "nonce", fileMismatch: () => new Error("file mismatch"), validateInitial: bytes => { if (bytes !== initial) throw new Error("initial mismatch"); }, claimFailure: cause => new Error("claim failed", { cause }), claimMismatch: () => new Error("claim mismatch") });
    return { state, journal, lock, initial, next, open };
  }
  it("pins and atomically replaces exact bytes with an exclusive retained claim", () => {
    const f = fixture();
    try {
      const j = f.open(); j.claim();
      assert.equal(readFileSync(f.lock, "utf8"), "nonce");
      assert.equal(statSync(f.lock).mode & 0o7777, 0o600);
      const previous = statSync(f.journal).ino;
      j.persist(() => f.next);
      assert.equal(readFileSync(f.journal, "utf8"), f.next);
      assert.equal(statSync(f.journal).mode & 0o7777, 0o600);
      assert.notEqual(statSync(f.journal).ino, previous);
      j.checkJournal(); j.checkClaim();
      assert.throws(() => j.claim(), /claim failed/);
      assert.throws(() => f.open(), /initial mismatch/);
      assert.equal(existsSync(join(f.state, "journal.1.tmp")), false);
    } finally { rmSync(f.state, { recursive: true, force: true }); }
  });
  it("rejects changed content, replacement inode and mode for claim and journal", () => {
    for (const target of ["lock", "journal"] as const) for (const tamper of ["content", "replacement", "mode"] as const) {
      const f = fixture();
      try {
        const j = f.open(); j.claim(); const path = f[target];
        if (tamper === "content") writeFileSync(path, "foreign");
        if (tamper === "replacement") { const other = join(f.state, "replacement"); writeFileSync(other, readFileSync(path), { mode: 0o600 }); renameSync(other, path); }
        if (tamper === "mode") chmodSync(path, 0o644);
        assert.throws(() => j.persist(() => f.next), /mismatch/);
        assert.equal(existsSync(join(f.state, "journal.1.tmp")), false);
      } finally { rmSync(f.state, { recursive: true, force: true }); }
    }
  });
  it("cannot bypass journal verification with an extra callback", () => {
    const f = fixture();
    try {
      const j = f.open(); j.claim();
      writeFileSync(f.journal, "foreign");
      assert.throws(() => Reflect.apply(j.persist, undefined, [() => f.next, () => {}]), /mismatch/);
      assert.equal(readFileSync(f.journal, "utf8"), "foreign");
      assert.equal(existsSync(join(f.state, "journal.1.tmp")), false);
    } finally { rmSync(f.state, { recursive: true, force: true }); }
  });
  it("retains colliding temporary and prior bytes and never adopts an existing claim", () => {
    const f = fixture();
    try {
      const j = f.open(); j.claim();
      const tmp = join(f.state, "journal.1.tmp"); writeFileSync(tmp, "foreign", { mode: 0o600 });
      assert.throws(() => j.persist(() => f.next), /EEXIST/);
      assert.equal(readFileSync(f.journal, "utf8"), f.initial);
      assert.equal(readFileSync(tmp, "utf8"), "foreign");
      assert.equal(readFileSync(f.lock, "utf8"), "nonce");
      const other = f.open(); assert.throws(() => other.claim(), /claim failed/);
      assert.throws(() => other.claim(), /claim failed/);
      assert.equal(readFileSync(tmp, "utf8"), "foreign");
    } finally { rmSync(f.state, { recursive: true, force: true }); }
  });
});

describe("owned tmux start claim characterization", () => {
  it("rejects invalid initial journals and retained claims before launch", async () => {
    for (const mode of ["journal", "journal-before-socket", "claim", "matching-claim", "socket-before-claim"]) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "otc-")));
      try {
        const profile = join(root, "profile"), fake = join(root, "fake"), sentinel = join(root, "spawned");
        mkdirSync(profile, { mode: 0o700 });
        writeFileSync(fake, `#!/bin/sh\nprintf spawned > '${sentinel}'\n`, { mode: 0o700 });
        const hash = createHash("sha256").update(readFileSync(fake)).digest("hex");
        const plan = prepareOwnedTmuxPlan({ contextRoot: join(root, "ctx"), runId: "test", profile, nodePath: fake, nodeSha256: hash, clientPath: fake, clientSha256: hash, timeoutMs: 1000 });
        const initial = readFileSync(plan.journal, "utf8"), lock = join(plan.state, "start.lock");
        if (mode === "journal" || mode === "journal-before-socket") writeFileSync(plan.journal, "foreign");
        if (mode === "claim" || mode === "matching-claim") writeFileSync(lock, mode === "claim" ? "foreign" : plan.nonce, { mode: 0o600 });
        if (mode === "socket-before-claim" || mode === "journal-before-socket") writeFileSync(plan.socket, "occupied");
        await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), mode.startsWith("journal") ? /journal phase or identity mismatch/ : mode.endsWith("claim") && mode !== "socket-before-claim" ? /start already claimed/ : /socket already exists/);
        assert.equal(existsSync(sentinel), false);
        assert.equal(readFileSync(plan.journal, "utf8"), mode.startsWith("journal") ? "foreign" : initial);
        assert.equal(existsSync(lock), mode === "claim" || mode === "matching-claim");
        if (mode === "claim" || mode === "matching-claim") assert.equal(readFileSync(lock, "utf8"), mode === "claim" ? "foreign" : plan.nonce);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
  it("retains a colliding pre-spawn temporary and claim without retry", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "otc-")));
    try {
      const profile = join(root, "profile"), fake = join(root, "fake"), sentinel = join(root, "spawned");
      mkdirSync(profile, { mode: 0o700 });
      writeFileSync(fake, `#!/bin/sh\nprintf spawned > '${sentinel}'\n`, { mode: 0o700 });
      const hash = createHash("sha256").update(readFileSync(fake)).digest("hex");
      const plan = prepareOwnedTmuxPlan({ contextRoot: join(root, "ctx"), runId: "test", profile, nodePath: fake, nodeSha256: hash, clientPath: fake, clientSha256: hash, timeoutMs: 1000 });
      const initial = readFileSync(plan.journal, "utf8"), tmp = join(plan.state, "journal.1.tmp"), lock = join(plan.state, "start.lock");
      writeFileSync(tmp, "foreign temporary", { mode: 0o600 });
      await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), /starting persistence failed/);
      assert.equal(readFileSync(plan.journal, "utf8"), initial);
      assert.equal(readFileSync(tmp, "utf8"), "foreign temporary");
      assert.equal(readFileSync(lock, "utf8"), plan.nonce);
      await assert.rejects(startOwnedTmuxContext(plan, { timeoutMs: 1000 }), /start already claimed/);
      assert.equal(existsSync(sentinel), false);
      assert.equal(readFileSync(plan.journal, "utf8"), initial);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("owned tmux component A", () => {
  it("prepares private inert plans, retains partial attempts and rejects reuse", () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "ot-")));
    try {
      const profile = join(parent, "profile"), client = join(parent, "fake"), log = join(parent, "called");
      mkdirSync(profile, { mode: 0o700 });
      writeFileSync(client, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, 'called')\n`, { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const opts = { contextRoot: join(parent, "ctx"), runId: "case-1", profile, nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: client, clientSha256: hash(client), timeoutMs: 1000 };
      process.env.HOME_SECRET = "must-not-copy";
      const plan = prepareOwnedTmuxPlan(opts);
      assert.equal(existsSync(log), false);
      assert.equal(plan.foreground.sha256, hash(client));
      assert.equal(plan.configSha256, hash(plan.config));
      assert.equal(plan.anchor.sha256, hash(plan.anchor.script));
      assert.equal(statSync(plan.anchor.script).mode & 0o777, 0o600);
      assert.deepEqual(plan.node, { path: opts.nodePath, sha256: hash(opts.nodePath) });
      assert.deepEqual(plan.foreground.args, ["-D", "-S", plan.socket, "-f", plan.config]);
      assert.equal(plan.foreground.executable, client);
      assert.equal(plan.environment.PATH, plan.privateBin);
      for (const key of ["TMUX", "TMUX_PANE", "REX_BLOCK", "HOME_SECRET"]) assert.equal(key in plan.environment, false);
      for (const p of [opts.contextRoot, plan.privateBin, plan.home, plan.fixture, plan.state]) assert.equal(statSync(p).mode & 0o777, 0o700);
      for (const p of [plan.journal, plan.config]) assert.equal(statSync(p).mode & 0o777, 0o600);
      const journal = JSON.parse(readFileSync(plan.journal, "utf8"));
      assert.deepEqual(journal, { version: 1, phase: "prepared", runId: opts.runId, nonce: plan.nonce });
      assert.match(plan.nonce, /^[a-f0-9]{32}$/);
      const config = readFileSync(plan.config, "utf8");
      assert.ok(config.includes(plan.nonce)); assert.match(config, /exec .*bash --noprofile --norc/);
      assert.match(config, /update-environment/); assert.match(config, /remain-on-exit/);
      assert.throws(() => prepareOwnedTmuxPlan(opts), /exist|retain/i);
      assert.throws(() => prepareOwnedTmuxPlan({ ...opts, contextRoot: join(parent, "bad"), runId: "../bad" }), /run/i);
      assert.throws(() => prepareOwnedTmuxPlan({ ...opts, contextRoot: join(profile, "inside") }), /profile|isolat/i);
      const partial = join(parent, "partial");
      assert.throws(() => prepareOwnedTmuxPlan({ ...opts, contextRoot: partial, clientSha256: "bad" }), /retain/i);
      assert.ok(existsSync(partial)); assert.equal(existsSync(log), false);
      assert.equal(JSON.parse(readFileSync(join(partial, "state", "journal.json"), "utf8")).phase, "preparing");
      assert.throws(() => prepareOwnedTmuxPlan({ ...opts, contextRoot: partial }), /exist|retain/i);
    } finally { delete process.env.HOME_SECRET; rmSync(parent, { recursive: true, force: true }); }
  });
});

describe("owned Rex anchor consumer", () => {
  function inProcessFixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-anchor-unit-")));
    const state = join(root, "state"), bin = join(root, "bin"), home = join(root, "home"), cwd = join(root, "cwd");
    for (const p of [state, bin, home, cwd]) mkdirSync(p, { mode: 0o700 });
    const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    const c = { version: 1, runId: "run", nonce: "a".repeat(32), nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), runnerSha256: hash(fileURLToPath(new URL("./integration/routing-runner.mjs", import.meta.url))), privateBin: bin, home, cwd, lifetimeMs: 1000 };
    const config = join(state, "anchor-config.json"); writeFileSync(config, JSON.stringify(c), { mode: 0o600 });
    const producer = { version: 1, phase: "before-exec", runId: c.runId, nonce: c.nonce, pid: process.pid, mode: "node", nodePath: c.nodePath, nodeSha256: c.nodeSha256, runnerSha256: c.runnerSha256 };
    writeFileSync(join(state, "node-producer.tmp"), JSON.stringify(producer), { mode: 0o600 }); linkSync(join(state, "node-producer.tmp"), join(state, "node-producer.json"));
    const prior = { cwd: process.cwd(), path: process.env.PATH, home: process.env.HOME, block: process.env.REX_BLOCK };
    process.chdir(cwd); process.env.PATH = bin; process.env.HOME = home; process.env.REX_BLOCK = "fixture-block";
    return { root, state, bin, home, cwd, c, config, producer, cleanup() {
      process.chdir(prior.cwd);
      for (const [k, v] of [["PATH", prior.path], ["HOME", prior.home], ["REX_BLOCK", prior.block]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      rmSync(root, { recursive: true, force: true });
    } };
  }
  function observeFixtureChild(child: ReturnType<typeof spawn>) {
    let observed = false, timedOut = false, fallback: ReturnType<typeof setTimeout> | undefined, childError: string | undefined;
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; observed: boolean; childError?: string }>(resolve => {
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (!child.kill("SIGKILL")) childError = "watchdog-signal-not-accepted"; } catch { childError = "watchdog-signal-failed"; }
        fallback = setTimeout(() => finish(null, null), 2000);
      }, 7000);
      function finish(code: number | null, signal: NodeJS.Signals | null) {
        clearTimeout(timer); if (fallback) clearTimeout(fallback);
        resolve({ code, signal, timedOut, observed, ...(childError ? { childError } : {}) });
      }
      child.once("exit", (code, signal) => { observed = true; finish(code, signal); });
      child.once("error", error => { childError = error.code || "child-error"; if (!child.pid) { observed = true; finish(null, null); } });
    });
    return { exit, isObserved: () => observed };
  }
  function waitReady(state: string) {
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>, done = false;
      const watcher = watch(state, () => check());
      function finish(error?: Error) { if (done) return; done = true; clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); }
      watcher.once("error", finish); timer = setTimeout(() => finish(new Error("ready deadline")), 2000);
      function check() { if (existsSync(join(state, "anchor-ready.json"))) finish(); }
      check();
    });
  }
  it("retains both packet read and close causes", async () => {
    const { readPacket } = await import("./integration/owned-rex-anchor.mjs");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-packet-"))), file = join(root, "packet");
    try {
      writeFileSync(file, "{", { mode: 0o600 });
      const closeFailure = new Error("secondary close");
      assert.throws(() => readPacket(file, "config", { close(fd: number) { closeSync(fd); throw closeFailure; } }), (error: any) => {
        assert.equal(error.errors.length, 2); assert.ok(error.errors[0].cause instanceof SyntaxError); assert.equal(error.errors[1].cause, closeFailure); return true;
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("fails when the state directory disappears instead of treating it as missing release", async () => {
    const { runAnchor } = await import("./integration/owned-rex-anchor.mjs");
    const f = inProcessFixture(), emitter = new EventEmitter() as any; let callback: () => void = () => {};
    emitter.close = () => {};
    try {
      const pending = runAnchor(f.config, { watch: (_p: string, cb: () => void) => { callback = cb; return emitter; } });
      renameSync(f.state, join(f.root, "retained-state")); callback();
      await assert.rejects(pending, /state/i);
    } finally { f.cleanup(); }
  });
  it("reports bounded safe CLI diagnostics without packet contents", () => {
    const f = inProcessFixture();
    try {
      writeFileSync(f.config, '{"secret-value":');
      const script = fileURLToPath(new URL("./integration/owned-rex-anchor.mjs", import.meta.url));
      assert.throws(() => execFileSync(f.c.nodePath, [script, f.config], { cwd: f.cwd, env: { PATH: f.bin, HOME: f.home, REX_BLOCK: "fixture-block" }, timeout: 5000, encoding: "utf8", stdio: "pipe" }), (e: any) => {
        assert.equal(e.status, 1); assert.match(e.stderr, /read\/config/); assert.doesNotMatch(e.stderr, /secret-value/); assert.ok(e.stderr.length < 256); return true;
      });
    } finally { f.cleanup(); }
  });
  it("treats only open-time missing release as absence and validates owner", async () => {
    const { readPacket } = await import("./integration/owned-rex-anchor.mjs");
    const f = inProcessFixture();
    try {
      assert.equal(readPacket(join(f.state, "missing"), "release"), null);
      assert.throws(() => readPacket(f.config, "config", { fstat(fd: number) { const s = fstatSync(fd); return { ...s, uid: s.uid + 1, isFile: () => true }; } }), /read config/);
      const missing = Object.assign(new Error("injected read failure"), { code: "ENOENT" });
      assert.throws(() => readPacket(f.config, "release", { read() { throw missing; } }), (e: any) => { assert.equal(e.cause, missing); return true; });
    } finally { f.cleanup(); }
  });
  it("rejects invalid configuration shapes, bounds and directory properties", async () => {
    const { validateConfig } = await import("./integration/owned-rex-anchor.mjs"); const f = inProcessFixture();
    try {
      validateConfig(f.c);
      for (const bad of [null, {}, { ...f.c, version: 2 }, { ...f.c, extra: true }, { ...f.c, lifetimeMs: 999 }, { ...f.c, lifetimeMs: 120001 }, { ...f.c, lifetimeMs: 1.5 }, { ...f.c, lifetimeMs: "1000" }, { ...f.c, runId: "../bad" }, { ...f.c, nonce: "bad" }, { ...f.c, nodePath: "relative" }, { ...f.c, nodeSha256: "bad" }]) assert.throws(() => validateConfig(bad));
      validateConfig({ ...f.c, lifetimeMs: 120000 });
      chmodSync(f.bin, 0o755); assert.throws(() => validateConfig(f.c)); chmodSync(f.bin, 0o700);
      const alias = join(f.root, "alias"); symlinkSync(f.bin, alias); assert.throws(() => validateConfig({ ...f.c, privateBin: alias }));
    } finally { f.cleanup(); }
  });
  it("rejects malformed, unsafe and unjoined config and producer packets", async () => {
    const { runAnchor } = await import("./integration/owned-rex-anchor.mjs");
    const cases: Array<[string, (f: ReturnType<typeof inProcessFixture>) => void]> = [
      ["config-mode", f => chmodSync(f.config, 0o644)],
      ["config-symlink", f => { unlinkSync(f.config); symlinkSync(join(f.state, "node-producer.tmp"), f.config); }],
      ["config-directory", f => { unlinkSync(f.config); mkdirSync(f.config); }],
      ["config-oversize", f => writeFileSync(f.config, "x".repeat(4097))],
      ["config-partial", f => writeFileSync(f.config, "{")],
      ["producer-missing", f => unlinkSync(join(f.state, "node-producer.json"))],
      ["producer-mode", f => chmodSync(join(f.state, "node-producer.tmp"), 0o644)],
      ["producer-symlink", f => { unlinkSync(join(f.state, "node-producer.json")); symlinkSync(join(f.state, "node-producer.tmp"), join(f.state, "node-producer.json")); }],
      ["producer-oversize", f => writeFileSync(join(f.state, "node-producer.tmp"), "x".repeat(4097))],
      ["producer-partial", f => writeFileSync(join(f.state, "node-producer.tmp"), "{")],
      ["producer-separate-inodes", f => { unlinkSync(join(f.state, "node-producer.json")); writeFileSync(join(f.state, "node-producer.json"), JSON.stringify(f.producer), { mode: 0o600 }); }],
      ["producer-extra-link", f => linkSync(join(f.state, "node-producer.tmp"), join(f.state, "extra"))],
      ["producer-pid", f => writeFileSync(join(f.state, "node-producer.tmp"), JSON.stringify({ ...f.producer, pid: process.pid + 1 }))],
      ["producer-hash", f => writeFileSync(join(f.state, "node-producer.tmp"), JSON.stringify({ ...f.producer, runnerSha256: "d".repeat(64) }))],
    ];
    for (const [name, change] of cases) {
      const f = inProcessFixture();
      try { change(f); await assert.rejects(runAnchor(f.config), undefined, name); assert.equal(existsSync(join(f.state, "anchor-ready.json")), false, name); }
      finally { f.cleanup(); }
    }
  });
  it("rejects node and runner pin drift and each incorrect environment fact", async () => {
    const { runAnchor } = await import("./integration/owned-rex-anchor.mjs");
    const cases: Array<[string, (f: ReturnType<typeof inProcessFixture>) => void]> = [
      ["node-hash", f => writeFileSync(f.config, JSON.stringify({ ...f.c, nodeSha256: "d".repeat(64) }))],
      ["node-path", f => writeFileSync(f.config, JSON.stringify({ ...f.c, nodePath: f.config }))],
      ["runner-hash", f => writeFileSync(f.config, JSON.stringify({ ...f.c, runnerSha256: "d".repeat(64) }))],
      ["cwd", f => writeFileSync(f.config, JSON.stringify({ ...f.c, cwd: f.home }))],
      ["PATH", f => { process.env.PATH = `${f.home}:${f.bin}`; }],
      ["HOME", f => { process.env.HOME = f.root; }],
      ["block-missing", () => { delete process.env.REX_BLOCK; }],
      ["block-control", () => { process.env.REX_BLOCK = "bad\nblock"; }],
      ["block-oversize", () => { process.env.REX_BLOCK = "x".repeat(513); }],
    ];
    for (const [name, change] of cases) {
      const f = inProcessFixture();
      try { change(f); await assert.rejects(runAnchor(f.config), undefined, name); assert.equal(existsSync(join(f.state, "anchor-ready.json")), false, name); }
      finally { f.cleanup(); }
    }
  });
  it("retains colliding ready files and closes watcher and timer", async () => {
    const { runAnchor } = await import("./integration/owned-rex-anchor.mjs");
    for (const mode of ["temporary", "final", "temporary-symlink", "final-symlink"]) {
      const f = inProcessFixture(), watcher = new EventEmitter() as any; let closed = 0, cleared = 0;
      watcher.close = () => { closed++; }; const path = join(f.state, mode.startsWith("temporary") ? "anchor-ready.tmp" : "anchor-ready.json");
      try {
        if (mode.endsWith("symlink")) symlinkSync(f.config, path); else writeFileSync(path, "existing", { mode: 0o600 });
        const original = mode.endsWith("symlink") ? readFileSync(f.config, "utf8") : readFileSync(path, "utf8");
        await assert.rejects(runAnchor(f.config, { watch: () => watcher, setTimeout: () => 7, clearTimeout: () => { cleared++; } }));
        assert.equal(closed, 1, mode); assert.equal(cleared, 1, mode);
        assert.equal(mode.endsWith("symlink") ? readFileSync(f.config, "utf8") : readFileSync(path, "utf8"), original);
        if (mode.startsWith("final")) assert.ok(existsSync(join(f.state, "anchor-ready.tmp")));
      } finally { f.cleanup(); }
    }
  });
  it("rejects invalid releases through the production packet reader", async () => {
    const { runAnchor } = await import("./integration/owned-rex-anchor.mjs");
    for (const mode of ["mode", "symlink", "oversize", "malformed", "version", "nonce", "pid", "extra"]) {
      const f = inProcessFixture(), release = join(f.state, "anchor-release.json"), watcher = new EventEmitter() as any; let closed = 0, cleared = 0;
      watcher.close = () => { closed++; };
      try {
        const data: any = { version: 1, runId: f.c.runId, nonce: f.c.nonce, pid: process.pid };
        if (mode === "version") data.version = 2;
        if (mode === "nonce") data.nonce = "b".repeat(32);
        if (mode === "pid") data.pid++;
        if (mode === "extra") data.extra = true;
        if (mode === "symlink") symlinkSync(f.config, release);
        else writeFileSync(release, mode === "oversize" ? "x".repeat(4097) : mode === "malformed" ? "{" : JSON.stringify(data), { mode: 0o600 });
        if (mode === "mode") chmodSync(release, 0o644);
        await assert.rejects(runAnchor(f.config, { watch: () => watcher, setTimeout: () => 7, clearTimeout: () => { cleared++; } }), undefined, mode);
        assert.equal(closed, 1, mode); assert.equal(cleared, 1, mode); assert.ok(existsSync(release));
      } finally { f.cleanup(); }
    }
  });
  it("handles early release, watch failures, duplicate and late events with cleanup", async () => {
    const { runAnchor } = await import("./integration/owned-rex-anchor.mjs");
    for (const mode of ["early", "later", "create", "timer-create", "error", "close", "expiry", "error-cleanup", "error-clear", "release-cleanup"]) {
      const f = inProcessFixture(), watcher = new EventEmitter() as any; let closed = 0, cleared = 0, callback: () => void = () => {}, deadline: () => void = () => {};
      const primary = new Error("watch failure"), secondary = new Error("close failure");
      watcher.close = () => { closed++; if (mode === "error-cleanup" || mode === "release-cleanup") throw secondary; };
      try {
        if (mode === "early" || mode === "release-cleanup") { const tmp = join(f.state, "release.tmp"); writeFileSync(tmp, JSON.stringify({ version: 1, runId: f.c.runId, nonce: f.c.nonce, pid: process.pid }), { mode: 0o600, flag: "wx" }); renameSync(tmp, join(f.state, "anchor-release.json")); }
        const p = runAnchor(f.config, { watch: (_path: string, cb: () => void) => { if (mode === "create") throw primary; callback = cb; return watcher; }, setTimeout: (cb: () => void) => { if (mode === "timer-create") throw primary; deadline = cb; return 7; }, clearTimeout: () => { cleared++; if (mode === "error-clear") throw secondary; } });
        if (mode === "later") { const tmp = join(f.state, "release.tmp"); writeFileSync(tmp, JSON.stringify({ version: 1, runId: f.c.runId, nonce: f.c.nonce, pid: process.pid }), { mode: 0o600, flag: "wx" }); renameSync(tmp, join(f.state, "anchor-release.json")); callback(); callback(); }
        if (mode === "error" || mode === "error-cleanup" || mode === "error-clear") watcher.emit("error", primary);
        if (mode === "close") watcher.emit("close");
        if (mode === "expiry") deadline();
        if (mode === "early" || mode === "later") assert.equal(await p, 0);
        else if (mode === "expiry") assert.equal(await p, 2);
        else if (mode === "error-cleanup" || mode === "error-clear") await assert.rejects(p, (e: any) => { assert.equal(e.errors[0].cause, primary); assert.equal(e.errors[1].cause, secondary); return true; });
        else if (mode === "release-cleanup") await assert.rejects(p, (e: any) => { assert.equal(e.cause, secondary); return true; });
        else await assert.rejects(p);
        assert.equal(closed, mode === "create" ? 0 : 1, mode); assert.equal(cleared, mode === "create" || mode === "timer-create" ? 0 : 1, mode);
        if (mode !== "create" && mode !== "timer-create") { callback(); deadline(); watcher.emit("error", new Error("late")); assert.equal(closed, 1); assert.equal(cleared, 1); }
      } finally { f.cleanup(); }
    }
  });
  it("rejects mismatched producer and release fields and unsupported versions", async () => {
    const { validateProducer, validateRelease } = await import("./integration/owned-rex-anchor.mjs");
    const c = { runId: "run", nonce: "a".repeat(32), nodePath: "/node", nodeSha256: "b".repeat(64), runnerSha256: "c".repeat(64) };
    const producer = { version: 1, phase: "before-exec", mode: "node", pid: 12, ...c };
    validateProducer(producer, c, 12);
    for (const bad of [{ version: 2 }, { phase: "after-exec" }, { mode: "bash" }, { pid: 13 }, { nonce: "b".repeat(32) }, { runId: "other" }, { nodePath: "/other" }, { nodeSha256: "d".repeat(64) }, { runnerSha256: "d".repeat(64) }, { extra: true }]) assert.throws(() => validateProducer({ ...producer, ...bad }, c, 12));
    const release = { version: 1, runId: c.runId, nonce: c.nonce, pid: 12 };
    validateRelease(release, c, 12);
    for (const bad of [{ version: 2 }, { pid: 13 }, { runId: "other" }, { nonce: "b".repeat(32) }, { extra: true }]) assert.throws(() => validateRelease({ ...release, ...bad }, c, 12));
  });
  for (const mode of ["bypass", "environment", "invalid-release", "expiry"] as const) it(`fails closed for ${mode}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-anchor-fail-")));
    let owned: ReturnType<typeof observeFixtureChild> | undefined;
    try {
      const bin = join(root, "bin"), home = join(root, "home"), profile = join(root, "profile"), state = join(root, "state"), cwd = join(root, "cwd");
      for (const p of [bin, home, profile, state, cwd]) mkdirSync(p, { mode: 0o700 });
      const fake = join(root, "fake"); writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const nodePath = realpathSync(process.execPath), nodeSha256 = hash(nodePath), runnerSha256 = hash(fileURLToPath(new URL("./integration/routing-runner.mjs", import.meta.url))), runId = "run", nonce = "a".repeat(32);
      const wrapper = prepareRouting({ privateBin: bin, home, profile, socket: join(root, "socket"), nodePath, nodeSha256, clientPath: fake, clientSha256: hash(fake), timeoutMs: 1000, backend: "rex", attestation: { version: 1, runId, nonce, receiptDir: state } });
      const config = join(state, "anchor-config.json"), script = fileURLToPath(new URL("./integration/owned-rex-anchor.mjs", import.meta.url));
      writeFileSync(config, JSON.stringify({ version: 1, runId, nonce, nodePath, nodeSha256, runnerSha256, privateBin: bin, home, cwd, lifetimeMs: 1000 }), { mode: 0o600 });
      const child = spawn(mode === "bypass" ? nodePath : wrapper.nodePath, [script, config], { cwd, env: { PATH: bin, HOME: mode === "environment" ? root : home, REX_BLOCK: "fixture-block" }, stdio: "ignore" });
      owned = observeFixtureChild(child);
      if (mode === "invalid-release") {
        await waitReady(state);
        const tmp = join(state, "release.tmp"); writeFileSync(tmp, JSON.stringify({ version: 1, runId, nonce, pid: child.pid! + 1 }), { flag: "wx", mode: 0o600 }); renameSync(tmp, join(state, "anchor-release.json"));
      }
      assert.deepEqual(await owned.exit, { code: mode === "expiry" ? 2 : 1, signal: null, timedOut: false, observed: true });
      if (mode === "bypass" || mode === "environment") assert.equal(existsSync(join(state, "anchor-ready.json")), false);
      if (mode === "invalid-release") assert.ok(existsSync(join(state, "anchor-release.json")));
    } finally { if (owned) await owned.exit; if (!owned || owned.isObserved()) rmSync(root, { recursive: true, force: true }); }
  });
  it("joins the actual wrapper producer, publishes readiness and exits only on exact release", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-anchor-")));
    const bin = join(root, "bin"), home = join(root, "home"), profile = join(root, "profile"), state = join(root, "state"), cwd = join(root, "cwd");
    let child: ReturnType<typeof spawn> | undefined;
    let owned: ReturnType<typeof observeFixtureChild> | undefined;
    try {
      for (const p of [bin, home, profile, state, cwd]) mkdirSync(p, { mode: 0o700 });
      const fake = join(root, "fake"); writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const nodePath = realpathSync(process.execPath), nodeSha256 = hash(nodePath), runnerSha256 = hash(fileURLToPath(new URL("./integration/routing-runner.mjs", import.meta.url)));
      const runId = "run-1", nonce = "a".repeat(32);
      const wrapper = prepareRouting({ privateBin: bin, home, profile, socket: join(root, "socket"), nodePath, nodeSha256, clientPath: fake, clientSha256: hash(fake), timeoutMs: 1000, backend: "rex", attestation: { version: 1, runId, nonce, receiptDir: state } });
      const config = join(state, "anchor-config.json");
      writeFileSync(config, JSON.stringify({ version: 1, runId, nonce, nodePath, nodeSha256, runnerSha256, privateBin: bin, home, cwd, lifetimeMs: 3000 }), { mode: 0o600 });
      const script = fileURLToPath(new URL("./integration/owned-rex-anchor.mjs", import.meta.url));
      child = spawn(wrapper.nodePath, [script, config], { cwd, env: { PATH: bin, HOME: home, REX_BLOCK: "fixture-block" }, stdio: "ignore" });
      owned = observeFixtureChild(child);
      const ready = join(state, "anchor-ready.json");
      await waitReady(state);
      const packet = JSON.parse(readFileSync(ready, "utf8"));
      assert.deepEqual(packet, { version: 1, runId, nonce, pid: child.pid, nodePath, nodeSha256, runnerSha256, cwd, privatePathFirst: true, homeMatches: true, rexBlock: "fixture-block" });
      assert.equal(statSync(ready).mode & 0o7777, 0o600);
      assert.equal(statSync(ready).ino, statSync(join(state, "anchor-ready.tmp")).ino);
      assert.equal(JSON.parse(readFileSync(join(state, "node-producer.json"), "utf8")).pid, packet.pid);
      const releaseTemp = join(state, "release-publish.tmp");
      writeFileSync(releaseTemp, JSON.stringify({ version: 1, runId, nonce, pid: packet.pid }), { mode: 0o600, flag: "wx" });
      renameSync(releaseTemp, join(state, "anchor-release.json"));
      assert.deepEqual(await owned.exit, { code: 0, signal: null, timedOut: false, observed: true }); child = undefined;
    } finally {
      if (owned) await owned.exit;
      if (!owned || owned.isObserved()) rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("private routing", () => {
  it("publishes opt-in producer evidence before transparent node exec and rejects duplicates", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "routing-attest-")));
    try {
      const bin = join(root, "bin"), home = join(root, "home"), profile = join(root, "profile"), receiptDir = join(root, "receipt");
      for (const p of [bin, home, profile, receiptDir]) mkdirSync(p, { mode: 0o700 });
      const cli = join(root, "fake"), marker = join(root, "target");
      writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const attestation = { version: 1 as const, runId: "run-1", nonce: "0123456789abcdef0123456789abcdef", receiptDir };
      const prepared = prepareRouting({ privateBin: bin, home, profile, socket: join(root, "socket"), nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: cli, clientSha256: hash(cli), timeoutMs: 1000, backend: "tmux", attestation });
      const receipt = join(receiptDir, "node-producer.json");
      const script = `const fs=require('fs'); JSON.parse(fs.readFileSync(${JSON.stringify(receipt)})); fs.writeFileSync(${JSON.stringify(marker)},String(process.pid)); process.exit(42)`;
      assert.throws(() => execFileSync(prepared.nodePath, ["-e", script], { env: {}, stdio: "ignore", timeout: 5000 }), (e: any) => e.status === 42);
      const record = JSON.parse(readFileSync(receipt, "utf8"));
      assert.equal(record.version, 1);
      assert.equal(record.runnerSha256, hash(fileURLToPath(new URL("./integration/routing-runner.mjs", import.meta.url))));
      assert.equal(record.pid, Number(readFileSync(marker, "utf8")));
      assert.equal(record.phase, "before-exec"); assert.equal(record.mode, "node");
      assert.equal(record.runId, attestation.runId); assert.equal(record.nonce, attestation.nonce);
      assert.equal(record.nodePath, realpathSync(process.execPath)); assert.equal(record.nodeSha256, hash(process.execPath));
      assert.equal(statSync(receipt).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(receiptDir).sort(), ["node-producer.json", "node-producer.tmp"]);
      assert.deepEqual(Object.keys(record).sort(), ["mode", "nodePath", "nodeSha256", "nonce", "phase", "pid", "runId", "runnerSha256", "version"].sort());
      unlinkSync(marker);
      assert.throws(() => execFileSync(prepared.nodePath, ["-e", script], { env: {}, stdio: "ignore", timeout: 5000 }));
      assert.equal(existsSync(marker), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("validates attestation at setup and invocation, retaining publication failures", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "routing-attest-bounds-")));
    try {
      const bin = join(root, "bin"), home = join(root, "home"), profile = join(root, "profile"), receiptDir = join(root, "receipt"), cli = join(root, "fake"), marker = join(root, "marker");
      for (const p of [bin, home, profile, receiptDir]) mkdirSync(p, { mode: 0o700 });
      writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const base = { privateBin: bin, home, profile, socket: join(root, "socket"), nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: cli, clientSha256: hash(cli), timeoutMs: 1000, backend: "tmux" as const };
      const a = { version: 1 as const, runId: "run", nonce: "a".repeat(32), receiptDir };
      for (const invalid of [{ ...a, version: 2 }, { ...a, nonce: "x" }, { ...a, runId: "../bad" }, { ...a, receiptDir: undefined }, null]) assert.throws(() => prepareRouting({ ...base, attestation: invalid } as any), /attestation/i);
      chmodSync(receiptDir, 0o755); assert.throws(() => prepareRouting({ ...base, attestation: a }), /directory/i); chmodSync(receiptDir, 0o700);
      const alias = join(root, "alias"); symlinkSync(receiptDir, alias); assert.throws(() => prepareRouting({ ...base, attestation: { ...a, receiptDir: alias } }), /directory/i);
      assert.deepEqual(readdirSync(bin), []);
      const prepared = prepareRouting({ ...base, attestation: a });
      const metadata = JSON.parse(readFileSync(join(bin, ".routing.json"), "utf8"));
      const config = JSON.parse(Buffer.from(metadata.config, "base64").toString());
      const runner = fileURLToPath(new URL("./integration/routing-runner.mjs", import.meta.url));
      const manifest = join(bin, ".routing.json"), originalManifest = readFileSync(manifest, "utf8");
      writeFileSync(manifest, JSON.stringify({ ...metadata, config: Buffer.from(JSON.stringify({ ...config, attestation: { ...a, version: 2 } })).toString("base64") }));
      assert.throws(() => buildRoutingBootstrapEnvironment({ home, privateBin: bin, profile, backend: "tmux" }), /routing/i);
      writeFileSync(manifest, originalManifest);
      for (const bad of [{ ...a, version: 2 }, { ...a, nonce: "bad" }, { ...a, receiptDir: alias }]) {
        const encoded = Buffer.from(JSON.stringify({ ...config, attestation: bad })).toString("base64");
        assert.throws(() => execFileSync(process.execPath, [runner, "node", encoded, "-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`], { env: {}, stdio: "ignore", timeout: 5000 }));
      }
      assert.equal(existsSync(marker), false);
      chmodSync(receiptDir, 0o755);
      assert.throws(() => execFileSync(prepared.nodePath, ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`], { env: {}, stdio: "ignore", timeout: 5000 }));
      assert.throws(() => buildRoutingBootstrapEnvironment({ home, privateBin: bin, profile, backend: "tmux" }), /routing/i);
      chmodSync(receiptDir, 0o700);
      execFileSync(join(bin, "sh"), ["-c", "true"], { env: {}, timeout: 5000 });
      execFileSync(join(bin, "bash"), ["-c", "true"], { env: {}, timeout: 5000 });
      execFileSync(prepared.backendPath, ["display"], { env: {}, timeout: 5000 });
      assert.deepEqual(readdirSync(receiptDir), []);
      symlinkSync(marker, join(receiptDir, "node-producer.tmp"));
      assert.throws(() => execFileSync(prepared.nodePath, ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`], { env: {}, stdio: "ignore", timeout: 5000 }));
      assert.equal(existsSync(marker), false); unlinkSync(join(receiptDir, "node-producer.tmp"));
      writeFileSync(join(receiptDir, "node-producer.json"), "existing");
      assert.throws(() => execFileSync(prepared.nodePath, ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`], { env: {}, stdio: "ignore", timeout: 5000 }));
      assert.equal(existsSync(marker), false); assert.equal(readFileSync(join(receiptDir, "node-producer.json"), "utf8"), "existing");
      assert.ok(existsSync(join(receiptDir, "node-producer.tmp")));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("routes fake clients, rejects overrides and retains command arguments", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "routing-")));
    try {
      const bin = join(root, "bin"), home = join(root, "home"), profile = join(root, "profile"), log = join(root, "log");
      for (const p of [bin, home, profile]) mkdirSync(p, { mode: 0o700 });
      const cli = join(root, "fake");
      writeFileSync(cli, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)))\n`, { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const base = { privateBin: bin, home, profile, socket: join(root, "owned.sock"), nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: cli, clientSha256: hash(cli), timeoutMs: 1000 };
      assert.throws(() => buildRoutingEnvironment({ home, privateBin: bin, profile, backend: "rex", anchors: { REX_BLOCK: "block:owned" } }), /routing|setup|manifest/i);
      assert.throws(() => prepareRouting({ ...base, clientSha256: "bad", backend: "rex" }), /fingerprint/i);
      chmodSync(bin, 0o755);
      assert.throws(() => prepareRouting({ ...base, backend: "rex" }), /private/i);
      chmodSync(bin, 0o700);
      const prepared = prepareRouting({ ...base, backend: "rex" });
      const env = buildRoutingEnvironment({ home, privateBin: bin, profile, backend: "rex", anchors: { REX_BLOCK: "block:owned" } });
      assert.deepEqual(buildRoutingBootstrapEnvironment({ home, privateBin: bin, profile, backend: "rex" }), Object.fromEntries(Object.entries(env).filter(([key]) => key !== "REX_BLOCK")));
      execFileSync(prepared.backendPath, ["-s", "block:owned", "split", "-b", "anchor", "--", "-Sbad"], { env });
      assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), ["--server", `unix://${base.socket}`, "--autostart=false", "--timeout", "1000ms", "-s", "block:owned", "split", "-b", "anchor", "--", "-Sbad"]);
      for (const arg of ["-Sbad", "-vSbad", "--server=bad", "--autostart=true"]) {
        writeFileSync(log, "unchanged");
        assert.throws(() => execFileSync(prepared.backendPath, ["split", arg], { env, stdio: "ignore" }));
        assert.equal(readFileSync(log, "utf8"), "unchanged");
      }
      assert.throws(() => prepareRouting({ ...base, backend: "rex" }), /exist|partial/i);
      writeFileSync(cli, "changed");
      assert.throws(() => execFileSync(prepared.backendPath, ["whoami"], { env, stdio: "ignore" }));
      assert.throws(() => execFileSync(prepared.nodePath, ["-v"], { env, stdio: "ignore" }));
      assert.throws(() => buildRoutingEnvironment({ home, privateBin: bin, profile, backend: "rex", anchors: { REX_BLOCK: "x", SECRET: "bad" } } as any), /anchor/i);
      const partialBin = join(root, "partial"); mkdirSync(partialBin, { mode: 0o700 });
      writeFileSync(join(partialBin, "node"), "keep");
      assert.throws(() => prepareRouting({ ...base, clientSha256: hash(cli), privateBin: partialBin, backend: "rex" }), /exist/i);
      assert.equal(readFileSync(join(partialBin, "node"), "utf8"), "keep");
      assert.ok(existsSync(join(partialBin, "rex")));
      assert.throws(() => buildRoutingEnvironment({ home, privateBin: partialBin, profile, backend: "rex", anchors: { REX_BLOCK: "block:owned" } }), /routing|setup|manifest/i);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("uses actual production availability with private fake clients and sh", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "routing-availability-")));
    try {
      for (const backend of ["tmux", "rex"] as const) {
        const dir = join(root, backend), bin = join(dir, "bin"), home = join(dir, "home"), profile = join(dir, "profile"), log = join(dir, "client-log");
        mkdirSync(dir, { mode: 0o700 }); for (const p of [bin, home, profile]) mkdirSync(p, { mode: 0o700 });
        const cli = join(dir, "fake"), hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
        writeFileSync(cli, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({block_id:'block:owned'}))\n`, { mode: 0o700 });
        prepareRouting({ privateBin: bin, home, profile, socket: join(dir, "socket"), nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: cli, clientSha256: hash(cli), timeoutMs: 3000, backend });
        const anchors = backend === "tmux" ? { TMUX: `${dir}/socket,1,0`, TMUX_PANE: "%1" } : { REX_BLOCK: "block:owned" };
        const env = buildRoutingEnvironment({ home, privateBin: bin, profile, backend, anchors });
        const moduleUrl = new URL(`../pi-extension/subagents/${backend}.ts`, import.meta.url).href;
        const functionName = backend === "rex" ? "isRexAvailable" : "isTmuxAvailable";
        const output = execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(moduleUrl)}); console.log(m.${functionName}())`], { env, encoding: "utf8" });
        assert.equal(output.trim(), "true", `${backend} production availability must find private sh`);
        if (backend === "rex") assert.deepEqual(JSON.parse(readFileSync(log, "utf8")).slice(-2), ["whoami", "--json"]);
        assert.equal(execFileSync("sh", ["-c", "printf '%s' \"$0\""], { env, encoding: "utf8" }), "/bin/sh");
        const alternate = join(dir, "alternate"), marker = join(dir, "fallback"); mkdirSync(alternate, { mode: 0o700 });
        writeFileSync(join(alternate, "sh"), `#!/bin/sh\nprintf fallback > '${marker}'\n`, { mode: 0o700 });
        assert.equal(env.PATH, bin); assert.ok(!env.PATH.split(":").includes(alternate));
        chmodSync(join(bin, "sh"), 0o600);
        assert.throws(() => execFileSync("sh", ["-c", "true"], { env, stdio: "ignore" }), /EACCES|ENOENT/);
        assert.throws(() => buildRoutingEnvironment({ home, privateBin: bin, profile, backend, anchors }), /routing|setup|manifest/i);
        rmSync(join(bin, "sh"));
        assert.throws(() => execFileSync("sh", ["-c", "true"], { env, stdio: "ignore" }), /ENOENT/);
        assert.throws(() => buildRoutingEnvironment({ home, privateBin: bin, profile, backend, anchors }), /routing|setup|manifest/i);
        assert.equal(existsSync(marker), false);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("imports without client action and bounds a stalled fake client", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "routing-timeout-")));
    try {
      const bin = join(root, "bin"), home = join(root, "home"), profile = join(root, "profile"), log = join(root, "started");
      for (const p of [bin, home, profile]) mkdirSync(p, { mode: 0o700 });
      const cli = join(root, "fake");
      writeFileSync(cli, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, 'started'); setTimeout(() => {}, 5000)\n`, { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const prepared = prepareRouting({ privateBin: bin, home, profile, socket: join(root, "socket"), nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: cli, clientSha256: hash(cli), timeoutMs: 500, backend: "tmux" });
      execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(new URL("./integration/routing-runner.mjs", import.meta.url).href)})`], { env: {}, stdio: "ignore" });
      assert.equal(existsSync(log), false);
      assert.throws(() => execFileSync(prepared.backendPath, ["capture-pane"], { env: {}, stdio: "ignore", timeout: 3000 }));
      assert.equal(readFileSync(log, "utf8"), "started");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("preserves tmux command flags and isolates an owned driver environment", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "routing-tmux-")));
    try {
      const bin = join(root, "bin"), home = join(root, "home"), profile = join(root, "profile"), log = join(root, "log");
      for (const p of [bin, home, profile]) mkdirSync(p, { mode: 0o700 });
      const cli = join(root, "fake");
      writeFileSync(cli, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)))\n`, { mode: 0o700 });
      const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const o = { privateBin: bin, home, profile, socket: join(root, "socket"), nodePath: realpathSync(process.execPath), nodeSha256: hash(process.execPath), clientPath: cli, clientSha256: hash(cli), timeoutMs: 1000, backend: "tmux" as const };
      const prepared = prepareRouting(o);
      const env = buildRoutingEnvironment({ home, privateBin: bin, profile, backend: "tmux", anchors: { TMUX: `${o.socket},1,0`, TMUX_PANE: "%1" } });
      execFileSync(prepared.backendPath, ["capture-pane", "-S", "-100", "-F", "fmt"], { env });
      assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), ["-N", "-S", o.socket, "capture-pane", "-S", "-100", "-F", "fmt"]);
      const bootstrap = buildRoutingBootstrapEnvironment({ home, privateBin: bin, profile, backend: "tmux" });
      assert.deepEqual(bootstrap, Object.fromEntries(Object.entries(env).filter(([key]) => key !== "TMUX" && key !== "TMUX_PANE")));
      assert.equal("REX_BLOCK" in bootstrap, false);
      for (const arg of ["-Sbad", "-Lfoo", "-f", "-D", "-N"]) {
        writeFileSync(log, "unchanged");
        assert.throws(() => execFileSync(prepared.backendPath, [arg, "capture-pane"], { env, stdio: "ignore" }));
        assert.equal(readFileSync(log, "utf8"), "unchanged");
      }
      assert.equal(execFileSync(prepared.nodePath, ["-p", "process.execPath"], { env, encoding: "utf8" }).trim(), realpathSync(process.execPath));
      const observe = async (command: string, args: string[]) => {
        const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = ""; child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { stdout += chunk; });
        const pid = child.pid;
        const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve([code, signal])); });
        return { pid, output: Number(stdout.trim()), code, signal };
      };
      assert.equal(execFileSync("bash", ["-c", "printf '%s' routing-bash"], { env, encoding: "utf8" }), "routing-bash");
      const direct = await observe(prepared.nodePath, ["-e", "console.log(process.pid); process.exit(42)"]);
      assert.equal(direct.output, direct.pid); assert.equal(direct.code, 42); assert.equal(direct.signal, null);
      const fixture = join(root, "env-node");
      writeFileSync(fixture, "#!/usr/bin/env node\nconsole.log(process.pid); process.exit(42)\n", { mode: 0o700 });
      const shebang = await observe(fixture, []);
      assert.equal(shebang.output, shebang.pid); assert.equal(shebang.code, 42); assert.equal(shebang.signal, null);
      const signalled = await observe(prepared.nodePath, ["-e", "require('fs').writeSync(1, String(process.pid)); process.kill(process.pid, 'SIGTERM')"]);
      assert.equal(signalled.output, signalled.pid); assert.equal(signalled.code, null); assert.equal(signalled.signal, "SIGTERM");
      writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const found = execFileSync("bash", ["-c", "command -v pi; command -v node; command -v tmux"], { env, encoding: "utf8" }).trim().split("\n");
      assert.deepEqual(found, [join(bin, "pi"), prepared.nodePath, prepared.backendPath]);
      assert.equal(env.PATH, bin);
      for (const extra of [":", ":.", ":/tmp"]) await assert.rejects(runOwnedDriver({ nodePath: realpathSync(process.execPath), runnerPath: join(root, "unused"), modulePath: join(root, "unused-module"), reportPath: join(root, "unused-report"), controllerPath: join(root, "unused-control"), timeoutMs: 1000, graceMs: 100, environment: { ...env, PATH: env.PATH + extra } }), /environment|privateBin/i);
      const module = join(root, "scenario.mjs"), output = join(root, "env.json");
      writeFileSync(module, `import {writeFileSync} from 'node:fs'; export function run(){writeFileSync(${JSON.stringify(output)}, JSON.stringify(Object.fromEntries(Object.keys(process.env).filter(key => key !== '__CF_USER_TEXT_ENCODING').map(key => [key, process.env[key]]))))}`);
      process.env.ROUTING_TEST_SECRET = "not-inherited";
      const options = { nodePath: realpathSync(process.execPath), runnerPath: fileURLToPath(new URL("./integration/driver.mjs", import.meta.url)), modulePath: module, reportPath: join(root, "report"), controllerPath: join(root, "controller"), timeoutMs: 5000, graceMs: 200, environment: env };
      const result = await runOwnedDriver(options);
      assert.equal(result.reportStatus, "completed");
      const observed = JSON.parse(readFileSync(output, "utf8"));
      // Exclude the injected marker before value lookup/persistence, not after reading it back.
      assert.equal(Object.hasOwn(observed, "__CF_USER_TEXT_ENCODING"), false);
      assert.deepEqual(observed, env);
      await assert.rejects(runOwnedDriver({ ...options, environment: { ...env, ROUTING_TEST_SECRET: "x" } }), /environment/i);
      const metadataPath = join(bin, ".routing.json"), metadata = readFileSync(metadataPath, "utf8");
      const saved = JSON.parse(metadata), runner = fileURLToPath(new URL("./integration/routing-runner.mjs", import.meta.url));
      writeFileSync(metadataPath, "{");
      assert.throws(() => buildRoutingEnvironment({ home, privateBin: bin, profile, backend: "tmux", anchors: { TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE } }), /routing|setup|manifest/i);
      writeFileSync(log, "untouched");
      for (const value of [{ ...saved, version: 2 }, { config: saved.config }, { version: 1, config: "bad" }]) {
        writeFileSync(metadataPath, JSON.stringify(value));
        assert.throws(() => buildRoutingEnvironment({ home, privateBin: bin, profile, backend: "tmux", anchors: { TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE } }), /routing|setup|manifest/i);
      }
      const config = JSON.parse(Buffer.from(saved.config, "base64").toString());
      for (const version of [undefined, 2]) {
        const altered = { ...config, version };
        writeFileSync(metadataPath, JSON.stringify({ ...saved, config: Buffer.from(JSON.stringify(altered)).toString("base64") }));
        assert.throws(() => buildRoutingEnvironment({ home, privateBin: bin, profile, backend: "tmux", anchors: { TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE } }), /routing|setup|manifest/i);
        assert.throws(() => execFileSync(process.execPath, [runner, "backend", Buffer.from(JSON.stringify(altered)).toString("base64"), "capture-pane"], { env, stdio: "ignore" }));
      }
      assert.equal(readFileSync(log, "utf8"), "untouched");
      writeFileSync(metadataPath, metadata);
      const alternate = join(root, "alternate"), marker = join(root, "fallback"); mkdirSync(alternate, { mode: 0o700 });
      for (const name of ["tmux", "node"]) writeFileSync(join(alternate, name), `#!/bin/sh\nprintf fallback > '${marker}'\n`, { mode: 0o700 });
      assert.equal(env.PATH, bin); assert.ok(!env.PATH.split(":").includes(alternate));
      chmodSync(prepared.nodePath, 0o600);
      assert.throws(() => execFileSync("node", [], { env, stdio: "ignore" }), /EACCES|ENOENT/);
      assert.equal(existsSync(marker), false);
      await assert.rejects(runOwnedDriver({ ...options, environment: env }), /routing|setup|manifest/i);
      chmodSync(prepared.nodePath, 0o700);
      const original = readFileSync(prepared.nodePath, "utf8");
      writeFileSync(prepared.nodePath, `${original}# drift\n`);
      await assert.rejects(runOwnedDriver({ ...options, environment: env }), /routing|setup|manifest/i);
      writeFileSync(prepared.nodePath, original);
      rmSync(prepared.backendPath);
      assert.throws(() => execFileSync("tmux", [], { env, stdio: "ignore" }), /ENOENT/);
      assert.equal(existsSync(marker), false);
      await assert.rejects(runOwnedDriver({ ...options, environment: env }), /routing|setup|manifest/i);
    } finally { delete process.env.ROUTING_TEST_SECRET; rmSync(root, { recursive: true, force: true }); }
  });
});

describe("correction result correlation", () => {
  it("matches exact attempt and digest even for early buffered results", async () => {
    const box = new EventMailbox(5);
    const digest = createHash("sha256").update("secret task").digest("hex");
    const event = (id: string, taskDigest: string) => ({ customType: "subagent_result", details: { name: "child", sessionId: "session", attemptId: id, taskDigest }, content: id });
    box.publish(event("old", digest)); box.publish(event("new", "0".repeat(64))); box.publish(event("new", digest));
    assert.equal((await box.waitFor({ customType: "subagent_result", name: "child", sessionId: "session", attemptId: "new", taskDigest: digest }, 100)).content, "new");
    box.close();
  });
  it("uses production registered renderer outcome, not absent exit code", () => {
    const mock = createMockExtensionApi(); subagentsModule.default(mock.api);
    const renderer = mock.registeredMessageRenderers.find(r => r.name === "subagent_result").renderer;
    const theme: any = { bg: (_: string, s: string) => s, fg: (_: string, s: string) => s, bold: (s: string) => s };
    for (const outcome of ["failed", "cancelled", "unknown"]) {
      const lines = renderer({ details: { name: "child", outcome }, content: "result" }, { expanded: true }, theme).render(80).join("\n");
      assert.ok(lines.includes(outcome)); assert.ok(!lines.includes("✓"));
    }
  });
});

describe("integration component A", () => {
  const digest = (sessionId: string) => createHash("sha256").update(`task-${sessionId}`).digest("hex");
  const event = (name: string, sessionId: string, content: string) => ({ customType: "subagent_result", details: { name, sessionId, attemptId: `attempt-${sessionId}`, taskDigest: digest(sessionId) }, content });
  it("buffers early events and correlates duplicate names and sessions", async () => {
    const box = new EventMailbox(4);
    box.publish(event("A", "1", "first"));
    box.publish(event("A", "1", "duplicate"));
    await assert.rejects(box.waitFor({ customType: "subagent_result", name: "A", sessionId: "1" }, 100), /attempt/i);
    const waiting = box.waitFor({ customType: "subagent_result", name: "B", sessionId: "2", attemptId: "attempt-2", taskDigest: digest("2") }, 1000);
    box.publish(event("B", "2", "second"));
    assert.equal((await waiting).content, "second");
    assert.equal((await box.waitFor({ customType: "subagent_result", name: "A", sessionId: "1", attemptId: "attempt-1", taskDigest: digest("1") }, 100)).content, "first");
    box.close();
  });
  it("fails closed on overflow and closure", async () => {
    const box = new EventMailbox(1);
    box.publish(event("A", "1", "one"));
    assert.throws(() => box.publish(event("A", "1", "two")), /overflow/i);
    await assert.rejects(box.waitFor({ customType: "subagent_result", name: "A", sessionId: "1", attemptId: "attempt-1", taskDigest: digest("1") }, 100), /overflow/i);
    const other = new EventMailbox(1);
    const pending = other.waitFor({ customType: "subagent_result", name: "A", sessionId: "1", attemptId: "attempt-1", taskDigest: digest("1") }, 1000);
    other.close();
    await assert.rejects(pending, /closed/i);
  });
  it("bounds deadlines, rejects invalid timeouts and removes abort listeners", async () => {
    const box = new EventMailbox(2);
    const match = { customType: "subagent_result", name: "A", sessionId: "1", attemptId: "attempt-1", taskDigest: digest("1") };
    await assert.rejects(box.waitFor(match, Infinity), /timeout/i);
    const controller = new AbortController();
    let listeners = 0;
    const add = controller.signal.addEventListener.bind(controller.signal);
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((...args: any[]) => { listeners++; return add(...args); }) as any;
    controller.signal.removeEventListener = ((...args: any[]) => { listeners--; return remove(...args); }) as any;
    const cancelled = box.waitFor(match, 1000, controller.signal);
    controller.abort();
    await assert.rejects(cancelled, /abort/i);
    assert.equal(listeners, 0);
    await assert.rejects(box.waitFor(match, 5, controller.signal), /abort/i);
    const timeoutController = new AbortController();
    let timeoutListeners = 0;
    const addTimeout = timeoutController.signal.addEventListener.bind(timeoutController.signal);
    const removeTimeout = timeoutController.signal.removeEventListener.bind(timeoutController.signal);
    timeoutController.signal.addEventListener = ((...args: any[]) => { timeoutListeners++; return addTimeout(...args); }) as any;
    timeoutController.signal.removeEventListener = ((...args: any[]) => { timeoutListeners--; return removeTimeout(...args); }) as any;
    await assert.rejects(box.waitFor(match, 5, timeoutController.signal), /timeout/i);
    assert.equal(timeoutListeners, 0);
    const ready = box.waitFor(match, 1000, timeoutController.signal);
    box.publish(event("A", "1", "ok"));
    assert.equal((await ready).content, "ok");
    assert.equal(timeoutListeners, 0);
    box.close();
  });
  it("routes registered status and denies mutating tools by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-fixture-"));
    const previous = process.env.PI_SUBAGENT;
    try {
      delete process.env.PI_SUBAGENT;
      const host = await createTestHost({ fixtureDir: dir, sessionId: "host-parent", initializer: subagentsModule.default });
      assert.ok(host.toolNames().includes("subagent_status"));
      const result = await host.invoke("subagent_status", { name: "unknown" });
      assert.equal(result.details.trackingState, "not-tracked");
      const records = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
      records.set("host-test", { id: "host-test", name: "owned", parentSessionId: "host-parent", surface: "%fixture" });
      try {
        assert.equal((await host.invoke("subagent_status", { name: "owned" })).details.records[0].trackingState, "tracked");
      } finally { records.delete("host-test"); }
      assert.equal(JSON.parse(readFileSync(host.sessionFile, "utf8")).id, "host-parent");
      await assert.rejects(host.invoke("subagent", { agent: "example", task: "test" }), /guard/i);
      await assert.rejects(host.invoke("subagent_message", { name: "example", message: "test" }), /guard/i);
      host.close();
    } finally { restoreEnvVar("PI_SUBAGENT", previous); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("integration component B", () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "integration-config-"));
    const source = join(root, "source"), profile = join(root, "profile"), artifacts = join(root, "artifacts"), fixtures = join(root, "fixtures");
    for (const dir of [source, profile, artifacts, fixtures, join(source, "pi-extension", "subagents")]) mkdirSync(dir, { recursive: true });
    const entry = join(source, "pi-extension", "subagents", "index.ts");
    writeFileSync(entry, `globalThis.__integrationFixtureImported = true; export function registerToolExtension(name,path) { globalThis.__integrationToolRegistration = { name, path }; } export default function(api) { api.registerTool({name:'subagent',execute: async () => { throw new Error('must not execute'); }}); api.on('session_start', (_e, ctx) => { api.registerTool({name:'subagent_status', execute: async () => ({details: {source: 'frozen', session: ctx.sessionManager.getSessionId()}})}); }); }`);
    const cli = join(root, "fake-cli"); writeFileSync(cli, "fixture binary"); chmodSync(cli, 0o700);
    const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const manifest = join(root, "source.json");
    writeFileSync(manifest, JSON.stringify({ version: 1, revision: "fixture-revision", files: { "pi-extension/subagents/index.ts": hash(entry) } }));
    const context = join(root, "context.json");
    writeFileSync(context, JSON.stringify({ version: 1, backend: "rex", runId: "run-a", anchors: { REX_BLOCK: "owned-block" } }));
    const config = { version: 1, backend: "rex", runId: "run-a", cli: { path: cli, sha256: hash(cli) }, model: "fixture/model", profile, source: { root: source, revision: "fixture-revision", manifest }, artifactDir: artifacts, fixtureDir: fixtures, contextManifest: context };
    return { root, entry, cli, manifest, context, config, env: { REX_BLOCK: "owned-block" } };
  }
  it("ignores ambient contexts when unconfigured and rejects malformed configuration", () => {
    assert.equal(validateIntegrationConfig(undefined, { REX_BLOCK: "ambient", TMUX: "ambient" }), null);
    assert.throws(() => validateIntegrationConfig({}, {}), /version/i);
    const f = fixture();
    try {
      assert.ok(validateIntegrationConfig(f.config, f.env));
      const configPath = join(f.root, "integration.json"); writeFileSync(configPath, JSON.stringify(f.config));
      assert.throws(() => getAvailableBackends({ ...f.env, PI_INTEGRATION_CONFIG: configPath }), /adapter/i);
      assert.throws(() => getAvailableBackends({ PI_INTEGRATION_CONFIG: "relative.json" }), /absolute/i);
      assert.throws(() => validateIntegrationConfig({ ...f.config, model: "" }, f.env), /model/i);
      assert.throws(() => validateIntegrationConfig({ ...f.config, profile: join(f.root, "missing") }, f.env), /profile/i);
      assert.throws(() => validateIntegrationConfig({ ...f.config, backend: "invalid" }, f.env), /backend/i);
      assert.throws(() => validateIntegrationConfig(f.config, { REX_BLOCK: "other" }), /anchor/i);
      assert.throws(() => validateIntegrationConfig({ ...f.config, artifactDir: f.config.profile }, f.env), /isolated/i);
      writeFileSync(f.context, JSON.stringify({ version: 1, backend: "rex", runId: "another", anchors: { REX_BLOCK: "owned-block" } }));
      assert.throws(() => validateIntegrationConfig(f.config, f.env), /context.*mismatch/i);
      writeFileSync(f.context, JSON.stringify({ version: 1, backend: "rex", runId: "run-a", anchors: { REX_BLOCK: "owned-block" } }));
      writeFileSync(f.cli, "changed");
      assert.throws(() => validateIntegrationConfig(f.config, f.env), /cli.*hash/i);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("rejects source drift, uncovered files, traversal and symlink escapes", () => {
    const f = fixture();
    try {
      const original = readFileSync(f.manifest, "utf8");
      const originalEntry = readFileSync(f.entry, "utf8");
      writeFileSync(f.entry, "changed");
      assert.throws(() => validateIntegrationConfig(f.config, f.env), /source.*hash/i);
      writeFileSync(f.entry, originalEntry);
      const manifest = JSON.parse(original); manifest.files["../escape"] = "0".repeat(64);
      writeFileSync(f.manifest, JSON.stringify(manifest));
      assert.throws(() => validateIntegrationConfig(f.config, f.env), /path/i);
      writeFileSync(f.manifest, original);
      writeFileSync(join(f.config.source.root, "pi-extension/subagents/extra.ts"), "extra");
      assert.throws(() => validateIntegrationConfig(f.config, f.env), /uncovered/i);
      rmSync(join(f.config.source.root, "pi-extension/subagents/extra.ts"));
      symlinkSync(f.cli, join(f.config.source.root, "pi-extension/subagents/link"));
      assert.throws(() => validateIntegrationConfig(f.config, f.env), /symlink/i);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("loads frozen module only after validation and starts registered session", async () => {
    const f = fixture();
    try {
      delete (globalThis as any).__integrationFixtureImported;
      await assert.rejects(createFrozenTestHost({ ...f.config, model: "" }, f.env), /model/i);
      assert.equal((globalThis as any).__integrationFixtureImported, undefined);
      assert.equal(existsSync(join(f.config.fixtureDir, "parent.jsonl")), false);
      const host = await createFrozenTestHost(f.config, f.env);
      assert.equal((globalThis as any).__integrationFixtureImported, true);
      assert.equal((await host.invoke("subagent_status", {})).details.source, "frozen");
      assert.equal((await host.invoke("subagent_status", {})).details.session, "run-a");
      await assert.rejects(host.invoke("subagent", {}), /attestation adapter/i);
      appendFileSync(f.entry, "\n// changed\n");
      await assert.rejects(host.invoke("subagent", {}), /source.*hash/i);
      host.close();
    } finally { delete (globalThis as any).__integrationFixtureImported; rmSync(f.root, { recursive: true, force: true }); }
  });
  it("registers only a manifest-pinned fixture extension on the frozen module", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.config.source.root, "fixture"));
      const member = "fixture/active.ts", path = join(f.config.source.root, member);
      writeFileSync(path, "export default function() {}\n");
      const manifest = JSON.parse(readFileSync(f.manifest, "utf8"));
      manifest.files[member] = createHash("sha256").update(readFileSync(path)).digest("hex");
      writeFileSync(f.manifest, JSON.stringify(manifest));
      const host = await createFrozenTestHost(f.config, f.env, undefined, member);
      assert.deepEqual((globalThis as any).__integrationToolRegistration, { name: "integration_active_tools", path: realpathSync(path) });
      host.close();
    } finally { delete (globalThis as any).__integrationToolRegistration; delete (globalThis as any).__integrationFixtureImported; rmSync(f.root, { recursive: true, force: true }); }
  });
  it("captures startup messages, records overflow and blocks later mutation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-fault-")); let emit: any; let executions = 0;
    try {
      const host = await createTestHost({ fixtureDir: dir, sessionId: "parent", mailboxCapacity: 1, validateMutation: () => true, initializer(api: any) {
        emit = (n: number) => api.sendMessage({ customType: "subagent_result", details: { name: "a", sessionId: "s" }, content: String(n) });
        api.on("session_start", () => emit(1));
        api.registerTool({ name: "subagent", execute: async () => { executions++; } });
      } });
      emit(2);
      assert.match(host.fault()!.message, /overflow/i);
      await assert.rejects(host.invoke("subagent", {}), /overflow/i);
      host.close(); emit(3);
      assert.equal(executions, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("records a late callback after close without throwing into it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-late-")); let send: any;
    try {
      const host = await createTestHost({ fixtureDir: dir, sessionId: "parent", initializer(api: any) { send = api.sendUserMessage; } });
      host.close();
      assert.doesNotThrow(() => send("late"));
      assert.match(host.fault()!.message, /capture failed/i);
      await assert.rejects(host.invoke("subagent", {}), /capture failed/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not execute after close while an asynchronous guard is pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-guard-")); let allow!: (value: boolean) => void; let executions = 0;
    try {
      const host = await createTestHost({ fixtureDir: dir, sessionId: "parent", validateMutation: () => new Promise<boolean>(resolve => { allow = resolve; }), initializer(api: any) { api.registerTool({ name: "subagent", execute: async () => { executions++; } }); } });
      const result = host.invoke("subagent", {}); host.close(); allow(true);
      await assert.rejects(result, /closed/i); assert.equal(executions, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("integration component C", () => {
  function fixture(cliSource: string) {
    const root = mkdtempSync(join(tmpdir(), "direct-probe-"));
    const artifactDir = join(root, "artifacts"), privateBin = join(root, "bin"), profile = join(root, "profile");
    mkdirSync(artifactDir, { mode: 0o700 }); mkdirSync(privateBin, { mode: 0o700 }); mkdirSync(profile);
    const cli = join(root, "fixture-cli"); writeFileSync(cli, cliSource); chmodSync(cli, 0o700);
    const sha256 = createHash("sha256").update(readFileSync(cli)).digest("hex");
    const probe = prepareProbe({ artifactDir, privateBin, runId: "run-a", nodePath: process.execPath, cliPath: cli, cliSha256: sha256, profile, model: "fixture/model" });
    const identity = { attemptId: "attempt-a", name: "test-agent", sessionPath: join(root, "session.jsonl") };
    return { root, cli, profile, probe, identity };
  }
  function launch(f: ReturnType<typeof fixture>, identity = f.identity, model = "fixture/model", profile = f.profile, extraEnv: Record<string, string> = {}) {
    return new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      const child = spawn(f.probe.shimPath, ["--model", model, "fixture-secret-prompt"], { stdio: "ignore", env: { PI_SUBAGENT_ID: identity.attemptId, PI_SUBAGENT_NAME: identity.name, PI_SUBAGENT_SESSION: identity.sessionPath, PI_CODING_AGENT_DIR: profile, FIXTURE_SECRET: "fixture-secret-env", ...extraEnv } });
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
  }
  it("records only the direct child's actual exit for zero and nonzero", { timeout: 5000 }, async () => {
    const f = fixture(`#!${process.execPath}\nprocess.exit(0);\n`);
    try {
      const gate = new ProbeLaunchGate(); gate.reserve("subagent", f.identity.name, "first-task");
      assert.equal((await launch(f)).code, 0);
      gate.bindReceipt({ details: { status: "started", id: f.identity.attemptId, name: f.identity.name, sessionFile: f.identity.sessionPath } });
      const record = gate.reconcile(f.probe);
      assert.equal(record.phase, "exit-observed"); assert.equal(record.exitCode, 0);
      assert.doesNotMatch(readFileSync(join(f.probe.runDir, `${f.identity.attemptId}.json`), "utf8"), /fixture-secret|session\.jsonl/);
      const next = { ...f.identity, attemptId: "attempt-b" };
      gate.reserve("subagent_message", next.name, "second-task");
      assert.equal((await launch(f, next)).code, 0);
      gate.bindReceipt({ details: { status: "started", id: next.attemptId, name: next.name, sessionFile: next.sessionPath } });
      assert.equal(gate.reconcile(f.probe).exitCode, 0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
    const g = fixture(`#!${process.execPath}\nprocess.exit(23);\n`);
    try { assert.equal((await launch(g)).code, 23); assert.equal(readProbe(g.probe, g.identity).exitCode, 23); }
    finally { rmSync(g.root, { recursive: true, force: true }); }
  });
  it("preserves spawn failure and blocks another launch or duplicate attempt", { timeout: 5000 }, async () => {
    const f = fixture("#!/nonexistent/probe-interpreter\n");
    try {
      assert.notEqual((await launch(f)).code, 0);
      assert.equal(readProbe(f.probe, f.identity).phase, "spawn-error");
      assert.notEqual((await launch(f)).code, 0);
      assert.notEqual((await launch(f, { ...f.identity, attemptId: "attempt-b" })).code, 0);
      assert.equal(readProbe(f.probe, f.identity).phase, "spawn-error");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("rejects duplicate completed attempts and a mismatched profile", { timeout: 5000 }, async () => {
    const f = fixture(`#!${process.execPath}\nprocess.exit(0);\n`);
    try {
      assert.equal((await launch(f)).code, 0);
      assert.notEqual((await launch(f)).code, 0);
      assert.equal(readProbe(f.probe, f.identity).exitCode, 0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
    const g = fixture(`#!${process.execPath}\nprocess.exit(0);\n`);
    try {
      assert.notEqual((await launch(g, g.identity, "fixture/model", g.root)).code, 0);
      assert.equal(readProbe(g.probe, g.identity).errorCode, "PROFILE_MISMATCH");
    } finally { rmSync(g.root, { recursive: true, force: true }); }
  });
  it("rejects CLI drift before spawning and retains the failed attempt", { timeout: 5000 }, async () => {
    const f = fixture(`#!${process.execPath}\nprocess.exit(0);\n`);
    try {
      writeFileSync(f.cli, `#!${process.execPath}\nprocess.exit(11);\n`);
      assert.notEqual((await launch(f)).code, 0);
      assert.equal(readProbe(f.probe, f.identity).errorCode, "CLI_MISMATCH");
      assert.notEqual((await launch(f, { ...f.identity, attemptId: "next" })).code, 0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("records a real signalled child exit, not a signal request", { timeout: 5000 }, async () => {
    const f = fixture(`#!${process.execPath}\nprocess.kill(process.pid, 'SIGTERM');\n`);
    try {
      assert.equal((await launch(f)).code, 128);
      const record = readProbe(f.probe, f.identity);
      assert.equal(record.phase, "exit-observed"); assert.equal(record.exitCode, null); assert.equal(record.signal, "SIGTERM");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("blocks retries when pre-delivery evidence is absent or malformed", () => {
    const f = fixture(`#!${process.execPath}\nprocess.exit(0);\n`);
    try {
      const gate = new ProbeLaunchGate(); gate.reserve("subagent", f.identity.name, "first-task");
      gate.bindReceipt({ details: { status: "started", id: f.identity.attemptId, name: f.identity.name, sessionFile: f.identity.sessionPath } });
      assert.throws(() => gate.reconcile(f.probe), /uncertain/i);
      assert.throws(() => gate.reserve("subagent", "other", "task"), /blocked/i);
      writeFileSync(join(f.probe.runDir, `${f.identity.attemptId}.json`), "{invalid");
      assert.throws(() => readProbe(f.probe, f.identity), /malformed/i);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("blocks invalid or ambiguous receipts and thrown delivery permanently", () => {
    for (const receipt of [{}, { details: { status: "started", id: "id", name: "wrong", sessionFile: "/tmp/x" } }, { details: { status: "failed", id: "id", name: "child", sessionFile: "/tmp/x" } }]) {
      const gate = new ProbeLaunchGate(); gate.reserve("subagent", "child", "task");
      assert.throws(() => gate.bindReceipt(receipt), /receipt/i);
      assert.throws(() => gate.reserve("subagent", "child", "task"), /blocked/i);
    }
    const gate = new ProbeLaunchGate(); gate.reserve("subagent", "child", "task"); gate.deliveryFailed();
    assert.throws(() => gate.reserve("subagent", "child", "task"), /blocked/i);
  });
  it("retains foreign replacement lock and refuses reconciliation", { timeout: 5000 }, async () => {
    const f = fixture(`#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.TEST_LOCK, 'foreign');\n`);
    try {
      const gate = new ProbeLaunchGate(); gate.reserve("subagent", f.identity.name, "task");
      assert.equal((await launch(f, f.identity, "fixture/model", f.profile, { TEST_LOCK: join(f.probe.runDir, "active.lock") })).code, 125);
      gate.bindReceipt({ details: { status: "started", id: f.identity.attemptId, name: f.identity.name, sessionFile: f.identity.sessionPath } });
      assert.equal(readProbe(f.probe, f.identity).phase, "exit-observed");
      assert.throws(() => gate.reconcile(f.probe), /uncertain/i);
      assert.equal(readFileSync(join(f.probe.runDir, "active.lock"), "utf8"), "foreign");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("rejects mismatches and never infers exit from close or signal request", { timeout: 5000 }, async () => {
    const f = fixture(`#!${process.execPath}\nprocess.exit(0);\n`);
    try {
      assert.notEqual((await launch(f, f.identity, "wrong/model")).code, 0);
      assert.equal(readProbe(f.probe, f.identity).phase, "spawn-error");
      assert.throws(() => readProbe(f.probe, { ...f.identity, name: "other" }), /identity/i);
      assert.throws(() => classifyProbeRecord({ phase: "close", exitCode: 0 }), /record/i);
      assert.throws(() => classifyProbeRecord({ phase: "signal-request", exitCode: 0 }), /record/i);
      const actual = readProbe(f.probe, f.identity);
      const pending = { ...actual, phase: "unknown" }; delete pending.errorCode;
      assert.equal(classifyProbeRecord(pending).phase, "unknown");
      assert.throws(() => classifyProbeRecord({ ...pending, exitCode: 0 }), /record/i);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});

describe("integration component D assertions", () => {
  function evidence() {
    const receipt = { details: { status: "started", id: "attempt-a", name: "child", sessionFile: "/fixture/child.jsonl" } };
    const entries = [
      { type: "session", id: "session-a" },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "task NOT_FINAL" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "FINAL_ABC" }], stopReason: "stop" } },
    ];
    const result = { customType: "subagent_result", details: { name: "child", attemptId: "attempt-a", taskDigest: createHash("sha256").update("fixture-task").digest("hex"), sessionId: "session-a", sessionFile: "/fixture/child.jsonl", outcome: "complete", reportedExitCode: 0 }, content: "FINAL_ABC" };
    const probe = { version: 1, runId: "run-a", attemptId: "attempt-a", name: "child", sessionSha256: sessionFingerprint("/fixture/child.jsonl"), cliSha256: "a".repeat(64), wrapperPid: 1, rootPid: 2, phase: "exit-observed", exitCode: 0, signal: null };
    return { receipt, entries, result, probe, marker: "FINAL_ABC", name: "child", task: "fixture-task", runId: "run-a", cliSha256: "a".repeat(64) };
  }
  it("blocks on timed-out tool delivery and distinguishes corrupt session records", async () => {
    const gate = new ProbeLaunchGate();
    let calls = 0;
    const host = { invoke: async () => { calls++; return await new Promise<any>(() => {}); }, mailbox: { waitFor: async () => ({}) }, fault: () => undefined };
    await assert.rejects(invokeStarted(host, gate, "subagent", { name: "child" }, 5), /task.*required/i);
    assert.equal(calls, 0);
    await assert.rejects(invokeStarted(host, gate, "subagent", { name: "child", task: "fixture-task" }, 5), /uncertain/i);
    assert.throws(() => gate.reserve("subagent", "child", "task"), /blocked/i);
    const dir = mkdtempSync(join(tmpdir(), "session-wait-"));
    try {
      const path = join(dir, "child.jsonl");
      writeFileSync(path, "{broken}\n");
      await assert.rejects(waitForSession(path, 100), /malformed/i);
      writeFileSync(path, JSON.stringify({ type: "session", id: "session-a" }) + "\n");
      assert.equal((await waitForSession(path, 100))[0].id, "session-a");
      await assert.rejects(waitForSession(join(dir, "missing"), 5), /deadline/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("requires started receipt, final assistant text, matching result and actual root exit", () => {
    const e = evidence(); assert.doesNotThrow(() => assertCompletion(e));
    assert.throws(() => assertCompletion({ ...e, marker: "NOT_FINAL" }), /assistant/i);
    assert.throws(() => assertCompletion({ ...e, receipt: { details: { ...e.receipt.details, status: "failed" } } }), /receipt/i);
    assert.throws(() => assertCompletion({ ...e, result: { ...e.result, details: { ...e.result.details, sessionId: "other" } } }), /result/i);
    assert.throws(() => assertCompletion({ ...e, result: { ...e.result, details: { ...e.result.details, attemptId: "old-attempt" } } }), /result/i);
    assert.throws(() => assertCompletion({ ...e, result: { ...e.result, details: { ...e.result.details, taskDigest: "0".repeat(64) } } }), /result/i);
    assert.throws(() => assertCompletion({ ...e, probe: { ...e.probe, exitCode: 1 } }), /probe/i);
    assert.throws(() => assertCompletion({ ...e, probe: { ...e.probe, phase: "unknown", exitCode: undefined, signal: undefined } }), /probe/i);
  });
  it("requires exact correlated question and separately persisted reply", () => {
    const e = evidence();
    const question = { customType: "subagent_question", details: { name: "child", sessionId: "session-a", question: "QUESTION_ABC" } };
    const entries = [e.entries[0], { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "ask_question", arguments: { question: "QUESTION_ABC" } }] } }, { type: "message", message: { role: "user", content: [{ type: "text", text: "REPLY_ABC" }] } }, { type: "message", message: { role: "assistant", content: [{ type: "text", text: "FINAL_ABC REPLY_ABC" }], stopReason: "stop" } }];
    const result = { ...e.result, content: "FINAL_ABC REPLY_ABC" };
    assert.doesNotThrow(() => assertQuestion({ ...e, entries, result, marker: "FINAL_ABC REPLY_ABC", question, questionText: "QUESTION_ABC", reply: "REPLY_ABC" }));
    assert.throws(() => assertQuestion({ ...e, entries, question: { ...question, details: { ...question.details, name: "other" } }, questionText: "QUESTION_ABC", reply: "REPLY_ABC" }), /question/i);
    assert.throws(() => assertQuestion({ ...e, entries: e.entries, question, questionText: "QUESTION_ABC", reply: "REPLY_ABC" }), /transcript/i);
  });
  it("requires retained permissions and fresh-session-bound resume summary", () => {
    const e = evidence();
    const old = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "OLD_MARKER" }] } };
    const entries = [e.entries[0], old, e.entries[2]];
    const input = { ...e, entries, boundary: 2, oldMarker: "OLD_MARKER", previousAttemptId: "attempt-old", previousSessionFile: "/fixture/child.jsonl", beforeAllowlist: "read,bash", afterAllowlist: "read,bash" };
    assert.doesNotThrow(() => assertRestrictedResume(input));
    assert.throws(() => assertRestrictedResume({ ...input, afterAllowlist: "read,bash,write" }), /allowlist/i);
    assert.throws(() => assertRestrictedResume({ ...input, marker: "OLD_MARKER" }), /assistant|new/i);
    assert.throws(() => assertRestrictedResume({ ...input, result: { ...e.result, content: "OLD_MARKER FINAL_ABC" } }), /old/i);
  });
});

describe("integration final foundations", () => {
  it("orchestrates registered host completion, question and restricted resume using owned fixture evidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orchestration-fixture-"));
    try {
      for (const kind of ["completion", "question", "resume", "reuse"]) {
        const root = join(dir, kind); mkdirSync(root); const parent = join(root, "parent"); mkdirSync(parent);
        const runDir = join(root, "probe"); mkdirSync(runDir);
        const probe = { runDir, shimPath: "/fixture/pi", runId: "run-a", cliSha256: "a".repeat(64) };
        const childPath = join(root, "child.jsonl");
        let api: any, count = 0, entries: any[] = [], task = "";
        let oldResult: any;
        const active = () => [
          { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `tool-${count}`, name: "integration_active_tools" }] } },
          { type: "message", message: { role: "toolResult", toolCallId: `tool-${count}`, toolName: "integration_active_tools", content: [{ type: "text", text: '["integration_active_tools","read"]' }] } },
        ];
        const flush = () => writeFileSync(childPath, entries.map(e => JSON.stringify(e)).join("\n") + "\n");
        const finish = (marker: string) => {
          entries.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: marker }] } }); flush();
          const id = `attempt-${count}`;
          writeFileSync(join(runDir, `${id}.json`), JSON.stringify({ version: 1, runId: "run-a", attemptId: id, name: "child", sessionSha256: sessionFingerprint(childPath), cliSha256: probe.cliSha256, wrapperPid: 1, rootPid: 2, phase: "exit-observed", exitCode: 0, signal: null }));
          const result = { customType: "subagent_result", details: { name: "child", attemptId: id, taskDigest: createHash("sha256").update(task).digest("hex"), sessionId: "session-a", sessionFile: childPath, outcome: "complete", reportedExitCode: 0 }, content: marker };
          if (kind === "resume" && count === 1) { oldResult = { ...result, content: "OLD_MARKER NEW_MARKER" }; api.sendMessage(oldResult); api.sendMessage(oldResult); }
          else api.sendMessage(result);
        };
        const receipt = () => ({ details: { status: "started", name: "child", id: `attempt-${count}`, sessionFile: childPath } });
        const host = await createTestHost({ fixtureDir: parent, sessionId: "parent", validateMutation: () => true, initializer(pi: any) {
          api = pi;
          pi.registerTool({ name: "subagent", async execute(_id: string, params: any) {
            task = params.task; count++; entries = [{ type: "session", id: "session-a" }];
            writeFileSync(`${childPath}.loadout.json`, JSON.stringify({ toolAllowlist: "read,integration_active_tools" }));
            if (kind === "resume" || kind === "reuse") entries.push(...active());
            if (kind === "question") {
              entries.push({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "ask_question", arguments: { question: "QUESTION" } }] } }); flush();
              pi.sendMessage({ customType: "subagent_question", details: { name: "child", sessionId: "session-a", question: "QUESTION" } });
            } else finish(kind === "resume" || kind === "reuse" ? "OLD_MARKER" : "FINAL_MARKER");
            return receipt();
          } });
          pi.registerTool({ name: "subagent_message", async execute(_id: string, params: any) {
            if (kind === "question") { entries.push({ type: "message", message: { role: "user", content: [{ type: "text", text: params.message }] } }); finish("FINAL_REPLY"); return { details: { status: "steered", name: "child", id: `attempt-${count}` } }; }
            if (kind === "resume") pi.sendMessage(oldResult);
            task = params.message; count++; entries.push(...active()); finish("NEW_MARKER"); return receipt();
          } });
        } });
        const ctx = { host, gate: new ProbeLaunchGate(), probe, timeout: 1000 };
        const params = { name: "child", agent: "fixture", task: kind === "reuse" ? "same-task" : kind };
        if (kind === "completion") await completionScenario(ctx, params, "FINAL_MARKER");
        else if (kind === "question") {
          const answer = await questionScenario(ctx, params, "QUESTION", "REPLY", "FINAL_REPLY");
          assert.equal(answer.result.details.taskDigest, createHash("sha256").update("question").digest("hex"));
          assert.equal(answer.result.details.attemptId, "attempt-1");
          assert.equal(answer.result.details.task, undefined, "result metadata must not copy the task prompt");
        }
        else if (kind === "resume") {
          const output = await restrictedResumeScenario(ctx, params, "resume-followup", "OLD_MARKER", "NEW_MARKER", ["read", "integration_active_tools"]);
          assert.equal(output.resumed.result.details.taskDigest, createHash("sha256").update("resume-followup").digest("hex"));
          assert.equal(output.resumed.result.details.attemptId, "attempt-2");
          assert.equal(output.resumed.result.details.task, undefined, "result metadata must not copy the task prompt");
          assert.equal(output.resumed.result.content, "NEW_MARKER");
        } else {
          await assert.rejects(restrictedResumeScenario(ctx, params, "same-task", "OLD_MARKER", "NEW_MARKER", ["read", "integration_active_tools"]), /restricted resume scenario failed/i);
          assert.equal(count, 1, "indistinguishable attempt must fail before resume delivery");
        }
        host.close();
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("requires correlated runtime tool results rather than sidecar claims", () => {
    const entries = [
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-a", name: "integration_active_tools" }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "call-a", toolName: "integration_active_tools", content: [{ type: "text", text: '["read","integration_active_tools"]' }] } },
    ];
    assert.doesNotThrow(() => assertActiveTools(entries, ["read", "integration_active_tools"]));
    assert.throws(() => assertActiveTools(entries, ["read", "write", "integration_active_tools"]), /active tools/i);
    assert.throws(() => assertActiveTools(entries.slice(1), ["read", "integration_active_tools"]), /correlated/i);
  });
  it("uses execution-generated output and own-window focus/layout, retaining surfaces on failure", async () => {
    let sent = ""; let focus = "anchor"; let exitCode = 0; let state = "exited"; const commands: string[] = [];
    const mux = { createSurface: () => "surface", createSurfaceSplit: () => "split", sendCommand: (s: string, command: string) => { sent = command; commands.push(`${s}:${command}`); }, readScreenAsync: async () => { const parts = [...sent.matchAll(/'([^']*)'/g)].map(x => x[1]); return `${parts[1]}${parts[2]}\n`; }, pollForExit: async () => ({ reason: "sentinel", exitCode: 0 }) };
    const owner = { attest: async () => true, inspect: async () => ({ window: "window", anchor: "anchor", focus, sizes: ["anchor", "surface", "split"].map(pane => ({ pane, width: 10, height: 10 })) }), inspectProgram: async (surface: string) => ({ surface, state, exitCode }) };
    const result = await surfaceScenario(mux, owner, 1000);
    assert.ok(!commands.some(x => x.includes("__SUBAGENT_DONE_0__"))); assert.ok(result.marker.startsWith("SURFACE_"));
    assert.ok(commands.some(x => x === "surface:exit")); assert.ok(commands.some(x => x === "split:exit"));
    focus = "other"; await assert.rejects(surfaceScenario(mux, owner, 1000), /focus/i);
    focus = "anchor"; exitCode = 1; await assert.rejects(surfaceScenario(mux, owner, 1000), /exit/i);
    exitCode = 0; state = "running"; await assert.rejects(surfaceScenario(mux, owner, 10), /deadline|exit/i);
    state = "unknown"; await assert.rejects(surfaceScenario(mux, owner, 1000), /unknown/i);
    await assert.rejects(surfaceScenario(mux, { ...owner, inspectProgram: async () => ({ surface: "foreign", state: "exited", exitCode: 0 }) }, 1000), /identity/i);
    let allocations = 0;
    await assert.rejects(surfaceScenario({ ...mux, createSurface: () => { allocations++; return "surface"; } }, { ...owner, inspectProgram: undefined }, 1000), /inspectProgram/i);
    assert.equal(allocations, 0);
  });
  it("external controller bounds a synchronous stall and reaps its owned driver", { timeout: 5000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "driver-controller-"));
    try {
      const runner = fileURLToPath(new URL("./integration/driver.mjs", import.meta.url));
      for (const [name, body] of [["busy", "while(true) {}"], ["pending", "await new Promise(() => {})"]]) {
        const fixture = join(dir, `${name}.mjs`), report = join(dir, `${name}.report`), controller = join(dir, `${name}.controller`);
        writeFileSync(fixture, `export async function run() { ${body} }\n`);
        const result = await runOwnedDriver({ nodePath: process.execPath, runnerPath: runner, modulePath: fixture, reportPath: report, controllerPath: controller, timeoutMs: 600, graceMs: 250 });
        assert.equal(result.phase, "deadline");
        assert.ok(result.exitObserved); assert.notEqual(result.signal, null);
        assert.equal(JSON.parse(readFileSync(controller, "utf8")).phase, "deadline-exit-observed");
        assert.equal(JSON.parse(readFileSync(report, "utf8")).phase, "starting");
        await assert.rejects(runOwnedDriver({ nodePath: process.execPath, runnerPath: runner, modulePath: fixture, reportPath: report, controllerPath: controller, timeoutMs: 600, graceMs: 250 }), /EEXIST/);
      }
      const done = join(dir, "done-controller.mjs"), report = join(dir, "done-controller.report"), controller = join(dir, "done-controller.controller");
      writeFileSync(done, "export async function run() {}\n");
      const observed = await runOwnedDriver({ nodePath: process.execPath, runnerPath: runner, modulePath: done, reportPath: report, controllerPath: controller, timeoutMs: 1000, graceMs: 250 });
      assert.equal(observed.phase, "exit-observed"); assert.equal(observed.reportStatus, "completed"); assert.equal(observed.exitCode, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("isolated driver retains deadline and completion reports without claiming agent success", { timeout: 5000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "test-driver-"));
    const driver = fileURLToPath(new URL("./integration/driver.mjs", import.meta.url));
    const run = (fixture: string, report: string) => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [driver, fixture, report, "100"], { stdio: "ignore", env: {} });
      child.once("error", reject); child.once("exit", code => resolve(code));
    });
    try {
      const done = join(dir, "done.mjs"), pending = join(dir, "pending.mjs");
      writeFileSync(done, "export async function run() {}\n"); writeFileSync(pending, "export async function run() { await new Promise(() => {}); }\n");
      const report = join(dir, "done.json"), timeoutReport = join(dir, "timeout.json");
      assert.equal(await run(done, report), 0); assert.equal(JSON.parse(readFileSync(report, "utf8")).phase, "completed");
      assert.equal(await run(pending, timeoutReport), 124); assert.equal(JSON.parse(readFileSync(timeoutReport, "utf8")).phase, "deadline");
      assert.equal(await run(done, report), 125); assert.equal(JSON.parse(readFileSync(report, "utf8")).phase, "completed");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("integration prerequisite gate", () => {
  it("does not infer a backend from ambient terminal context", () => {
    assert.deepEqual(getAvailableBackends({ TMUX: "ambient", REX_BLOCK: "ambient" }), []);
  });

  it("rejects explicit configuration until the owned-context adapter exists", () => {
    assert.throws(() => getAvailableBackends({ PI_TEST_BACKEND: "rex" }), /adapter/i);
  });
});

import {
  getLeafId,
  getNewEntries,
  countSessionEntryLines,
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  registerName,
  resolveNameInRegistry,
  nameRegistryPath,
  writeSubagentLoadout,
  loadoutSidecarPath,
  type SubagentLoadout,
  resetSessionIndexCache,
  resolveSessionFileById,
  findLastAssistantMessage,
  appendBranchSummary,
  copySessionFile,
  mergeNewEntries,
  seedSubagentSessionFile,
  summarizeSessionStats,
} from "../pi-extension/subagents/session.ts";

import { shellEscape } from "../pi-extension/subagents/tmux.ts";
import {
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatStatusLine,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
  parseStatusConfig,
} from "../pi-extension/subagents/status.ts";
import {
  COMPACTION_MARK,
  createCompactionWatcher,
  formatCompactionCeilingLine,
  formatCompactionCeilingSteer,
  formatCompactionWarnSteer,
} from "../pi-extension/subagents/compaction-watch.ts";
import {
  createSubagentActivityRecorder,
  getSubagentActivityFile,
  readSubagentActivityFile,
} from "../pi-extension/subagents/activity.ts";
import {
  shouldMarkUserTookOver,
  shouldAutoExitOnAgentEnd,
  findLatestAssistantError,
  runningChildrenCount,
} from "../pi-extension/subagents/subagent-done.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import { __pollForExitTest__ } from "../pi-extension/subagents/tmux.ts";

describe("status inspection feature", () => {
  it("registers a scoped status tool", async () => {
    const mock = createMockExtensionApi();
    const previous = process.env.PI_SUBAGENT;
    try { delete process.env.PI_SUBAGENT; subagentsModule.default(mock.api); }
    finally { restoreEnvVar("PI_SUBAGENT", previous); }
    const tool = mock.registeredTools.find((t) => t.name === "subagent_status");
    assert.ok(tool, "subagent_status must be registered");
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    map.set("status-test", { id: "status-test", name: "owned", parentSessionId: "parent", task: "secret", surface: "%1" });
    try {
      const ctx = { sessionManager: { getSessionId: () => "parent" } };
      const result = await tool.execute("call", {}, undefined, undefined, ctx);
      assert.equal(result.details.total, 1);
      assert.ok(!JSON.stringify(result).includes("secret"));
      assert.equal((await tool.execute("call", { name: "owned" }, undefined, undefined, { sessionManager: { getSessionId: () => "other" } })).details.trackingState, "not-tracked");
      await assert.rejects(tool.execute("call", { name: " " }, undefined, undefined, ctx), /non-blank/);
    } finally { map.delete("status-test"); }
  });
  it("registers only for root or an explicitly granted child", () => {
    const oldChild = process.env.PI_SUBAGENT;
    const oldGrant = process.env.PI_SUBAGENT_STATUS_ALLOWED;
    try {
      for (const [child, grant, expected] of [[undefined, undefined, true], [undefined, "0", true], ["1", undefined, false], ["1", "0", false], ["1", "yes", false], ["1", "1", true]] as const) {
        restoreEnvVar("PI_SUBAGENT", child); restoreEnvVar("PI_SUBAGENT_STATUS_ALLOWED", grant);
        const mock = createMockExtensionApi();
        subagentsModule.default(mock.api);
        assert.equal(mock.registeredTools.some(t => t.name === "subagent_status"), expected);
      }
    } finally { restoreEnvVar("PI_SUBAGENT", oldChild); restoreEnvVar("PI_SUBAGENT_STATUS_ALLOWED", oldGrant); }
  });
  it("inspects only owned live records", () => {
    const runtime = createLiveSubagentRuntime({ send() {}, backendLabel: () => null });
    const record = { id: "1", name: "child", parentSessionId: "parent", task: "secret", surface: "%1", cli: "pi" } as any;
    runtime.register(record);
    const result = (runtime as any).inspect("parent");
    assert.equal(result.total, 1);
    assert.equal(result.records[0].processState, "unverified");
    assert.equal(result.records[0].capabilities.nativeInbox, "unverified");
    assert.ok(!JSON.stringify(result).includes("secret"));
    assert.equal((runtime as any).inspect("other").total, 0);
  });
  it("handles ambiguity, bounds, capabilities and missing owners", () => {
    const runtime = createLiveSubagentRuntime({ send() {}, backendLabel: () => null });
    const inspect = runtime.inspect;
    const long = "😀".repeat(120);
    for (let i = 0; i < 23; i++) runtime.register({ id: String(i), name: i < 2 ? "duplicate" : long + i, parentSessionId: "p", task: "private-task", surface: i === 0 ? "block:abc" : i === 1 ? "%123" : "other", cli: i === 0 ? "claude" : i === 1 ? undefined : "other" } as any);
    runtime.register({ id: "foreign", name: "foreign", parentSessionId: "q", surface: "%1" } as any);
    runtime.register({ id: "unowned", name: "unowned", surface: "%1" } as any);
    assert.equal(inspect(undefined).total, 0);
    assert.equal(inspect("p", "foreign").trackingState, "not-tracked");
    assert.equal(inspect("p", "unowned").processState, "unknown");
    assert.equal(inspect("p", "duplicate").trackingState, "ambiguous");
    assert.throws(() => inspect("p", "  "), /non-blank/);
    const list = inspect("p");
    assert.equal(list.total, 23); assert.equal(list.omitted, 3); assert.equal(list.records?.length, 20);
    assert.equal(list.records?.[0].backendHint, "rex");
    assert.equal(list.records?.[0].capabilities.resumeAfterExit, "unsupported");
    assert.equal(list.records?.[0].capabilities.nativeInbox, "not-enabled");
    assert.equal(list.records?.[1].capabilities.nativeInbox, "unverified");
    assert.equal(list.records?.[1].backendHint, "tmux");
    assert.equal(list.records?.[1].capabilities.resumeAfterExit, "requires-retained-loadout");
    assert.equal(list.records?.[2].runner, "unknown");
    assert.equal(list.records?.[2].backendHint, "unknown");
    assert.equal(Array.from(list.records![2].name).length, 80);
    assert.deepEqual(list.records![2].truncatedFields, ["name"]);
    assert.deepEqual(list.records![0].truncatedFields, []);
    assert.equal(inspect("p", long + "2").total, 1);
    assert.ok(!JSON.stringify(list).includes("private-task"));
    assert.ok(JSON.stringify(list).length < 20000);
  });
  it("reports every truncated field and bounds Unicode JSON bytes across 20 records", () => {
    const runtime = createLiveSubagentRuntime({ send() {}, backendLabel: () => null });
    const long = "😀\u0000".repeat(100);
    for (let i = 0; i < 20; i++) runtime.register({ id: long + i, name: long + i, parentSessionId: "p", surface: long, statusState: { currentKind: long } } as any);
    const result = runtime.inspect("p");
    assert.equal(result.records?.length, 20);
    assert.deepEqual(result.records?.[0].truncatedFields, ["id", "name", "surface", "cachedStatus"]);
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") < 50000);
    assert.equal(runtime.inspect("p", long + "19").total, 1);
  });
});

describe("resume session inflight guard", () => {
  it("serializes canonical session aliases, permits different sessions, and retains uncertain dispatch", async () => {
    const { createResumeSessionGuard } = await import("../pi-extension/subagents/resume.ts");
    const dir = realpathSync(createTestDir()), alias = join(dir, "alias"), real = join(dir, "real");
    mkdirSync(real); symlinkSync(real, alias);
    const guard = createResumeSessionGuard();
    let release!: () => void, calls = 0;
    try {
      const first = guard.run(join(real, "one.jsonl"), async (dispatched: () => void) => { calls++; dispatched(); await new Promise<void>(r => { release = r; }); });
      await assert.rejects(guard.run(join(alias, "one.jsonl"), async () => { calls++; }), /busy|in.flight/i);
      await guard.run(join(alias, "two.jsonl"), async () => { calls++; });
      assert.equal(calls, 2); release(); await first;
      await guard.run(join(alias, "one.jsonl"), async () => {});
      await assert.rejects(guard.run(join(real, "one.jsonl"), async (dispatched: () => void) => { dispatched(); throw new Error("uncertain"); }), /uncertain/);
      await assert.rejects(guard.run(join(alias, "one.jsonl"), async () => {}), /busy|uncertain/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("resumeSubagent actual tool path", () => {
  it("registered watchdog steers an unfenced sibling but not a fenced managed target", () => {
    const dir = createTestDir();
    try {
      const bin = join(dir, "bin"), config = join(dir, "config"), agents = join(config, "agents");
      mkdirSync(bin); mkdirSync(agents, { recursive: true }); mkdirSync(join(dir, ".pi"));
      writeFileSync(join(dir, ".pi", "subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 5, maxDepth: 2, maxTotalLaunches: 10 }));
      writeFileSync(join(agents, "worker.md"), '---\nname: worker\ntools: read\ninteractive: false\n---\nWorker\n');
      writeFileSync(join(bin, "tmux"), '#!/bin/sh\ncase "$1" in split-window) if [ -e "$FIXTURE_DIR/split" ]; then echo "%sibling"; else : > "$FIXTURE_DIR/split"; echo "%target"; fi;; send-keys) printf "%s\\n" "$*" >> "$FIXTURE_DIR/ops";; capture-pane|select-layout|kill-pane) :;; *) exit 1;; esac\n', { mode: 0o755 });
      const extensionUrl = new URL("../pi-extension/subagents/index.ts", import.meta.url).href;
      const limitsUrl = new URL("../pi-extension/subagents/delegation-limits.ts", import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict'; import fs from 'node:fs'; import {mkdirSync,writeFileSync,appendFileSync,readFileSync,realpathSync} from 'node:fs'; import {join} from 'node:path'; import {syncBuiltinESMExports} from 'node:module';
        const originalRead=fs.readFileSync; fs.readFileSync=(p,...args)=>String(p).endsWith('/config.json') ? JSON.stringify({status:{enabled:true},compactionWatch:{enabled:true,warnAt:6,ceilingAt:20}}) : originalRead(p,...args); syncBuiltinESMExports();
        const {default:extension,__test__}=await import(${JSON.stringify(extensionUrl)}); fs.readFileSync=originalRead; syncBuiltinESMExports();
        const {fenceSubtreeStop,reserveDelegation,bindDelegation,finishDelegation,dispatchSubtreeChildWork}=await import(${JSON.stringify(limitsUrl)}); const {startNativeReceiver}=await import(${JSON.stringify(new URL('../pi-extension/subagents/native-messaging.ts', import.meta.url).href)}); const {registerName,readNameRegistry}=await import(${JSON.stringify(new URL('../pi-extension/subagents/session.ts', import.meta.url).href)});
        const realSetInterval=globalThis.setInterval, realClearInterval=globalThis.clearInterval;
        const intervals=new Set(); globalThis.setInterval=(fn,ms)=>{if(ms===100)return realSetInterval(fn,ms);const h={fn};intervals.add(h);return h}; globalThis.clearInterval=h=>intervals.has(h)?intervals.delete(h):realClearInterval(h);
        const dir=realpathSync(process.env.FIXTURE_DIR), sd=join(dir,'sessions'), parent=join(sd,'parent.jsonl'); mkdirSync(sd,{recursive:true}); writeFileSync(parent,JSON.stringify({type:'session',id:'parent'})+'\\n');
        const tools=[],handlers=new Map(),pi={on(n,f){handlers.set(n,f)},registerTool(t){tools.push(t)},registerCommand(){},registerMessageRenderer(){},sendUserMessage(){},sendMessage(){}};
        extension(pi); const ctx={cwd:dir,sessionManager:{getSessionDir:()=>sd,getSessionId:()=> 'parent',getSessionFile:()=>parent},ui:{setWidget(){}}}; await handlers.get('session_start')({},ctx);
        const spawn=tools.find(t=>t.name==='subagent'), launch=async name=>await spawn.execute('id',{agent:'worker',name,task:'task',cwd:dir},undefined,undefined,ctx);
        const a=await launch('target'), b=await launch('sibling'); assert.equal(a.details.status,'started'); assert.equal(b.details.status,'started');
        const target=__test__.runningSubagents.get(a.details.id), sibling=__test__.runningSubagents.get(b.details.id); assert.equal(target.surface,'%target'); assert.equal(sibling.surface,'%sibling'); assert.ok(target.delegationReservation && sibling.delegationReservation);
        const receivers=[];
        for(const r of [target,sibling]) {
          writeFileSync(r.sessionFile,JSON.stringify({type:'session',id:r.id})+'\\n');
          let receiver; receiver=startNativeReceiver({sessionFile:r.sessionFile,attempt:r.id,dispatchWork:dispatch=>dispatchSubtreeChildWork(r.delegationReservation,()=>__test__.runningSubagents.get(r.id)===r,dispatch),send(text){appendFileSync(join(dir,'ops'),'native-message '+r.surface+' '+text+'\\n');void receiver.observe({role:'user',content:[{type:'text',text}]})},onError(e){throw e}});
          receivers.push(receiver);
        }
        const tick=()=>{assert.ok(intervals.size); for(const h of [...intervals]) h.fn()}; const marks=()=>Array.from({length:6},()=>'{"type":"compaction"}').join('\\n')+'\\n';
        const ops=()=>readFileSync(join(dir,'ops'),'utf8'); const count=(s,p)=>s.split('\\n').filter(x=>x.includes('send-keys') && x.includes(p) && x.includes('Harness compaction-watch checkpoint')).length;
        const wait=async pred=>{const deadline=Date.now()+3000; while(!pred()){if(Date.now()>deadline)throw Error('watchdog dispatch deadline; ops='+ops()); await new Promise(r=>setImmediate(r))}};
        tick(); for(const r of [target,sibling]) appendFileSync(r.sessionFile,marks()); const baseline=ops(); tick(); await wait(()=>count(ops(),'%target')>count(baseline,'%target') && count(ops(),'%sibling')>count(baseline,'%sibling'));
        const registry=join(sd,'artifacts','parent'); registerName(registry,'alias',readNameRegistry(registry).target);
        const message=tools.find(t=>t.name==='subagent_message'), send=async(name,text)=>message.execute('id',{name,message:text},undefined,undefined,ctx);
        let prior=ops(); assert.equal((await send('target','direct-positive')).details.status,'runtime-observed'); assert.match(ops().slice(prior.length),/native-message %target.*direct-positive/s);
        prior=ops(); assert.equal((await send('alias','alias-positive')).details.status,'runtime-observed'); assert.match(ops().slice(prior.length),/native-message %target.*alias-positive/s);
        // Seed prior completed attempts as ledger fixtures; this is not evidence of process exit.
        const reservation=target.delegationReservation, template=readNameRegistry(registry).target, loadout=JSON.parse(readFileSync(target.sessionFile+'.loadout.json','utf8'));
        for(const name of ['past-positive','past-fenced']) { const file=join(sd,name+'.jsonl'); writeFileSync(file,JSON.stringify({type:'session',id:name})+'\\n'); const previous=await reserveDelegation(reservation.tree,{childSession:file,attempt:name,depth:1}); await bindDelegation(previous,loadout); await finishDelegation(previous); registerName(registry,name,{...template,sessionFile:file,sessionId:name}); }
        prior=ops(); const resumed=await send('past-positive','resume-positive'); assert.equal(resumed.details.status,'started'); assert.ok(ops().length>prior.length,'registered resume must dispatch fake backend');
        const {StructuredOutputValidator}=await import(${JSON.stringify(new URL('../pi-extension/subagents/structured-output.ts', import.meta.url).href)}); const {persistStructuredContract}=await import(${JSON.stringify(new URL('../pi-extension/subagents/structured-output-contract.ts', import.meta.url).href)});
        const validator=new StructuredOutputValidator(), prepared=await validator.prepare('{"type":"object"}'); await validator.dispose(); assert.equal(prepared.status,'valid');
        const structuredFile=join(sd,'past-structured.jsonl'); writeFileSync(structuredFile,JSON.stringify({type:'session',id:'past-structured'})+'\\n'); const marker=persistStructuredContract(structuredFile,prepared.descriptor);
        const oldStructured=await reserveDelegation(reservation.tree,{childSession:structuredFile,attempt:'past-structured',depth:1}); await bindDelegation(oldStructured,{...loadout,structuredOutput:marker}); await finishDelegation(oldStructured); registerName(registry,'past-structured',{...template,sessionFile:structuredFile,sessionId:'past-structured',structuredOutput:marker});
        const originalPrepare=StructuredOutputValidator.prototype.prepare; let entered,release; const reached=new Promise(r=>entered=r), gate=new Promise(r=>release=r); StructuredOutputValidator.prototype.prepare=async function(...args){entered(); await gate; return originalPrepare.apply(this,args)};
        const racing=send('past-structured','structured-racing'); await reached; const raceBefore=ops();
        await fenceSubtreeStop(reservation.tree,{requestId:'00000000-0000-4000-8000-000000000001',incarnation:'00000000-0000-4000-8000-000000000002',ownerSession:reservation.tree.parentSession,ownerAttempt:null,targetSession:reservation.session,reservationAttempt:reservation.attempt,runtimeAttempt:target.id},()=>true);
        release(); await assert.rejects(racing,/fence/i); StructuredOutputValidator.prototype.prepare=originalPrepare; assert.equal(ops(),raceBefore,'fence during schema preflight must block backend dispatch');
        const before=ops(); for(const r of [target,sibling]) appendFileSync(r.sessionFile,marks()); tick(); await wait(()=>count(ops(),'%sibling')>count(before,'%sibling')); assert.equal(count(ops(),'%target'),count(before,'%target'),'fenced target must not receive watchdog steer');
        prior=ops(); await assert.rejects(send('target','direct-rejected'),/fence/i); await assert.rejects(send('alias','alias-rejected'),/fence/i); assert.equal(ops(),prior);
        assert.equal((await send('sibling','sibling-positive')).details.status,'runtime-observed'); assert.match(ops().slice(prior.length),/native-message %sibling.*sibling-positive/s);
        prior=ops(); await assert.rejects(launch('late'),/fence/i); await assert.rejects(send('past-fenced','resume-rejected'),/fence/i); assert.equal(ops(),prior);
        for(const receiver of receivers)receiver.stop();
        await handlers.get('session_shutdown')({},ctx); assert.equal(intervals.size,0);
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 20000, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, FIXTURE_DIR: dir, HOME: dir, PI_CODING_AGENT_DIR: config, PI_SUBAGENT_MUX: "tmux", PI_SUBAGENT_SHELL_READY_DELAY_MS: "0", TMUX: "fixture", TMUX_PANE: "%parent", REX_BLOCK: "" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("retains abandoned watcher ownership across shutdown and blocks public controls", () => {
    const dir = createTestDir();
    try {
      const bin = join(dir, "bin"), config = join(dir, "config"), agents = join(config, "agents");
      mkdirSync(bin); mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, "worker.md"), '---\nname: worker\ntools: read\n---\nWorker\n');
      writeFileSync(join(bin, "tmux"), '#!/bin/sh\necho "$1" >> "$FIXTURE_DIR/ops"\ncase "$1" in split-window) echo "%fixture";; capture-pane) if [ ! -e "$FIXTURE_DIR/once" ]; then : > "$FIXTURE_DIR/once"; : > "$FIXTURE_DIR/ready"; read x < "$FIXTURE_DIR/gate"; echo "__SUBAGENT_DONE_0__"; fi;; send-keys|kill-pane|select-layout) :;; *) exit 1;; esac\n', { mode: 0o755 });
      execFileSync("mkfifo", [join(dir, "gate")]);
      const extensionUrl = new URL("../pi-extension/subagents/index.ts", import.meta.url).href;
      const sessionUrl = new URL("../pi-extension/subagents/session.ts", import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict';
        import {mkdirSync,writeFileSync,readFileSync,realpathSync,chmodSync,existsSync,watch} from 'node:fs'; import {join,dirname,basename} from 'node:path';
        import extension, {__test__} from ${JSON.stringify(extensionUrl)}; import {registerName,readNameRegistry} from ${JSON.stringify(sessionUrl)};
        import {startNativeReceiver,publishQuestionNotification,claimQuestionNotification} from ${JSON.stringify(new URL('../pi-extension/subagents/native-messaging.ts', import.meta.url).href)};
        const intervals=new Set(); globalThis.setInterval=(fn)=>{const h={fn}; intervals.add(h); return h}; globalThis.clearInterval=h=>intervals.delete(h);
        const dir=realpathSync(process.env.FIXTURE_DIR), sd=join(dir,'sessions'), parent=join(sd,'parent.jsonl'); mkdirSync(sd,{recursive:true}); writeFileSync(parent,JSON.stringify({type:'session',id:'parent'})+'\\n');
        const tools=[], handlers=new Map(), messages=[]; let notify; const pi={on(n,f){handlers.set(n,f)},registerTool(t){tools.push(t)},registerCommand(){},registerMessageRenderer(){},sendUserMessage(){},sendMessage(m){messages.push(m);notify?.(m)}};
        extension(pi); let parentId='parent',widget; const ctx={cwd:dir,hasUI:true,sessionManager:{getSessionDir:()=>sd,getSessionId:()=>parentId,getSessionFile:()=>parent},ui:{setWidget(_key,value){widget=value}}};
        const rendered=()=>widget(null,null).render(120).join('\\n').replace(/\\x1b\\[[0-9;]*m/g,'');
        await handlers.get('session_start')({},ctx);
        const tool=n=>tools.find(t=>t.name===n), call=(n,p)=>tool(n).execute('id',p,undefined,undefined,ctx);
        const ready=new Promise((resolve,reject)=>{const w=watch(dir,()=>{if(existsSync(join(dir,'ready'))){w.close();clearTimeout(t);resolve()}});const t=setTimeout(()=>{w.close();reject(Error('poll entry deadline'))},3000)});
        const started=await call('subagent',{agent:'worker',name:'worker',task:'task',cwd:dir}); assert.equal(started.details.status,'started'); await ready;
        writeFileSync(started.details.sessionFile,JSON.stringify({type:'session',id:'child'})+'\\n');
        const registry=join(sd,'artifacts','parent'), entry=readNameRegistry(registry).worker; registerName(registry,'alias',entry);
        const child=join(realpathSync(dirname(started.details.sessionFile)),basename(started.details.sessionFile)); chmodSync(dirname(child),0o700);
        const receiver=startNativeReceiver({sessionFile:child,attempt:started.details.id,send(){},onError(){},intervalMs:10000});
        const q=receiver.askQuestion({name:'worker',agent:'worker',question:'Which?'}); publishQuestionNotification(q); claimQuestionNotification(child,started.details.id,'worker','worker');
        const ask=child+'.ask', intent=join(child+'.native-messaging',q.incarnation,'notification-'+q.questionId+'.json');
        const askBefore=readFileSync(ask,'utf8'), intentBefore=readFileSync(intent,'utf8'); receiver.stop();
        const notified=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('watcher notification deadline')),3000); notify=m=>{clearTimeout(timer);resolve(m)}});
        await handlers.get('session_shutdown')({},ctx);
        assert.equal(__test__.runningSubagents.get(started.details.id).trackingState,'retained-uncertain'); assert.equal(messages.length,0);
        writeFileSync(join(dir,'gate'),'go\\n');
        const observed=await notified; assert.equal(observed.details.outcome,'cancelled'); assert.match(observed.content,/termination is not established/);
        assert.equal(intervals.size,0,'retained child leaves no automatic interval');
        assert.match(rendered(),/0 active.*1 uncertain/); assert.match(rendered(),/worker.*uncertain/i); assert.doesNotMatch(rendered(),/1 running/);
        await handlers.get('session_start')({},ctx);
        const before=readFileSync(join(dir,'ops'),'utf8');
        const status=await call('subagent_status',{name:'worker'}); assert.equal(status.details.records[0].trackingState,'retained-uncertain'); assert.equal(status.details.records[0].processState,'unknown');
        for(const p of [{name:'worker',message:'x'},{name:'worker',message:'x',delivery:'terminal'},{name:'worker',message:'x',delivery:'native',questionId:'q'},{name:'alias',message:'x'}]) await assert.rejects(call('subagent_message',p),/retained|reconcile|unknown/i);
        await assert.rejects(call('subagent_stop',{name:'worker',action:'abort-request'}),/retained|reconcile|unknown/i);
        assert.equal(readFileSync(join(dir,'ops'),'utf8'),before); assert.ok(!before.includes('kill-pane'));
        const active=await call('subagent',{agent:'worker',name:'new-worker',task:'task',cwd:dir}); assert.equal(active.details.status,'started'); assert.ok(intervals.size>0);
        assert.match(rendered(),/1 active.*1 uncertain/); assert.match(rendered(),/worker.*uncertain/i); assert.match(rendered(),/new-worker/);
        const opsBefore=readFileSync(join(dir,'ops'),'utf8'); for(const h of [...intervals]) h.fn();
        assert.equal(readFileSync(ask,'utf8'),askBefore); assert.equal(readFileSync(intent,'utf8'),intentBefore); assert.equal(readFileSync(join(dir,'ops'),'utf8'),opsBefore); assert.ok(!messages.some(m=>m.customType==='subagent_question'));
        parentId='other'; assert.equal((await call('subagent_status',{name:'worker'})).details.trackingState,'not-tracked');
        await handlers.get('session_shutdown')({},ctx); assert.equal(intervals.size,0);
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 20000, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, FIXTURE_DIR: dir, HOME: dir, PI_CODING_AGENT_DIR: config, PI_SUBAGENT_MUX: "tmux", PI_SUBAGENT_SHELL_READY_DELAY_MS: "0", TMUX: "fixture", TMUX_PANE: "%parent", REX_BLOCK: "" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("protects replacement ownership and its compaction subscription from an old public watcher", () => {
    const dir = createTestDir();
    try {
      const bin = join(dir, "bin"), config = join(dir, "config"), agents = join(config, "agents");
      mkdirSync(bin); mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, "worker.md"), '---\nname: worker\ntools: read\n---\nWorker\n');
      writeFileSync(join(bin, "tmux"), '#!/bin/sh\necho "$1" >> "$FIXTURE_DIR/ops"\ncase "$1" in split-window) echo "%fixture";; capture-pane) : > "$FIXTURE_DIR/ready"; read x < "$FIXTURE_DIR/gate"; echo "__SUBAGENT_DONE_0__";; send-keys|kill-pane|select-layout) :;; *) exit 1;; esac\n', { mode: 0o755 });
      execFileSync("mkfifo", [join(dir, "gate")]);
      const extensionUrl = new URL("../pi-extension/subagents/index.ts", import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict'; import fs from 'node:fs'; import {mkdirSync,writeFileSync,readFileSync,existsSync,watch,realpathSync} from 'node:fs'; import {join} from 'node:path'; import {syncBuiltinESMExports} from 'node:module';
        const originalRead=fs.readFileSync; fs.readFileSync=(p,...args)=>String(p).endsWith('/config.json') ? JSON.stringify({status:{enabled:true},compactionWatch:{enabled:true,warnAt:6,ceilingAt:20}}) : originalRead(p,...args); syncBuiltinESMExports();
        const {default:extension,__test__}=await import(${JSON.stringify(extensionUrl)}); fs.readFileSync=originalRead; syncBuiltinESMExports();
        const intervals=new Set(); globalThis.setInterval=(fn)=>{const h={fn};intervals.add(h);return h}; globalThis.clearInterval=h=>intervals.delete(h);
        const dir=realpathSync(process.env.FIXTURE_DIR), sd=join(dir,'sessions'), parent=join(sd,'parent.jsonl'); mkdirSync(sd,{recursive:true}); writeFileSync(parent,JSON.stringify({type:'session',id:'parent'})+'\\n');
        let notify; const tools=[],handlers=new Map(),pi={on(n,f){handlers.set(n,f)},registerTool(t){tools.push(t)},registerCommand(){},registerMessageRenderer(){},sendUserMessage(){},sendMessage(m){notify?.(m)}};
        extension(pi); const ctx={cwd:dir,sessionManager:{getSessionDir:()=>sd,getSessionId:()=> 'parent',getSessionFile:()=>parent},ui:{setWidget(){}}};
        const ready=new Promise((resolve,reject)=>{const w=watch(dir,()=>{if(existsSync(join(dir,'ready'))){w.close();clearTimeout(t);resolve()}});const t=setTimeout(()=>{w.close();reject(Error('poll deadline'))},3000)});
        const spawn=tools.find(t=>t.name==='subagent'); const started=await spawn.execute('id',{agent:'worker',name:'worker',task:'task',cwd:dir},undefined,undefined,ctx); await ready;
        // Wait for the launch's debounced layout before taking the ownership baseline.
        await new Promise((resolve,reject)=>{const finish=(error)=>{w.close();clearTimeout(t);error?reject(error):resolve()};const check=()=>{try{if(readFileSync(join(dir,'ops'),'utf8').split('\\n').includes('select-layout'))finish()}catch(error){finish(error)}};const w=watch(dir,check);const t=setTimeout(()=>finish(Error('launch layout deadline')),3000);check()});
        const original=__test__.runningSubagents.get(started.details.id), freshFile=join(dir,'replacement.jsonl');
        writeFileSync(freshFile,Array.from({length:6},()=>'{"type":"compaction"}').join('\\n')+'\\n');
        const replacement={...original,name:'replacement',surface:'%replacement',sessionFile:freshFile,interactive:false,abortController:new AbortController()}; __test__.runningSubagents.set(original.id,replacement);
        const initial=readFileSync(join(dir,'ops'),'utf8'); for(const h of [...intervals]) h.fn();
        const before=readFileSync(join(dir,'ops'),'utf8'); assert.ok(before.length>initial.length && before.slice(initial.length).includes('send-keys'),'replacement compaction subscription must be exercised');
        let notified=false; notify=()=>{notified=true};
        writeFileSync(join(dir,'gate'),'go\\n'); const deadline=Date.now()+3000; while(original.trackingState!=='retained-uncertain'){if(Date.now()>deadline)throw Error('completion deadline');await new Promise(r=>setImmediate(r))} await new Promise(r=>setImmediate(r)); assert.equal(notified,false,'superseded watcher must not notify');
        assert.equal(__test__.runningSubagents.get(original.id),replacement); for(const h of [...intervals]) h.fn();
        assert.equal(readFileSync(join(dir,'ops'),'utf8'),before,'old completion must not close surface or release replacement subscription');
        await handlers.get('session_shutdown')({},ctx);
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 20000, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, FIXTURE_DIR: dir, HOME: dir, PI_CODING_AGENT_DIR: config, PI_SUBAGENT_MUX: "tmux", PI_SUBAGENT_SHELL_READY_DELAY_MS: "0", TMUX: "fixture", TMUX_PANE: "%parent", REX_BLOCK: "" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not publish a superseded same-session watcher for legacy or structured attempts", () => {
    for (const structured of [false, true]) {
      const dir = createTestDir();
      try {
        const bin=join(dir,'bin'), config=join(dir,'config'), agents=join(config,'agents'); mkdirSync(bin); mkdirSync(agents,{recursive:true});
        writeFileSync(join(agents,'worker.md'),'---\nname: worker\ntools: read\n---\nWorker\n');
        writeFileSync(join(bin,'tmux'), '#!/bin/sh\ncase "$1" in split-window) if [ ! -e "$FIXTURE_DIR/first" ]; then : > "$FIXTURE_DIR/first"; echo "%first"; else echo "%second"; fi;; capture-pane) case "$4" in %first) n=1;; *) n=2;; esac; : > "$FIXTURE_DIR/ready$n"; read x < "$FIXTURE_DIR/gate$n"; echo "__SUBAGENT_DONE_0__";; send-keys|kill-pane|select-layout) :;; *) exit 1;; esac\n',{mode:0o755});
        execFileSync('mkfifo',[join(dir,'gate1'),join(dir,'gate2')]);
        const script=`
          import assert from 'node:assert/strict'; import {mkdirSync,writeFileSync,existsSync,watch,realpathSync} from 'node:fs'; import {join} from 'node:path';
          import extension,{__test__} from ${JSON.stringify(new URL('../pi-extension/subagents/index.ts', import.meta.url).href)};
          const dir=realpathSync(process.env.FIXTURE_DIR),sd=join(dir,'sessions'),parent=join(sd,'parent.jsonl'); mkdirSync(sd,{recursive:true});writeFileSync(parent,JSON.stringify({type:'session',id:'parent'})+'\\n');
          const tools=[],handlers=new Map(),messages=[];let notify;const pi={on(n,f){handlers.set(n,f)},registerTool(t){tools.push(t)},registerCommand(){},registerMessageRenderer(){},sendUserMessage(){},sendMessage(m){messages.push(m);notify?.(m)}};
          extension(pi);const ctx={cwd:dir,sessionManager:{getSessionDir:()=>sd,getSessionId:()=> 'parent',getSessionFile:()=>parent},ui:{setWidget(){}}};
          const waitFile=name=>new Promise((resolve,reject)=>{if(existsSync(join(dir,name)))return resolve();const w=watch(dir,()=>{if(existsSync(join(dir,name))){w.close();clearTimeout(t);resolve()}});const t=setTimeout(()=>{w.close();reject(Error('ready deadline'))},4000)});
          Math.random=()=>0.5;
          const spawn=tools.find(t=>t.name==='subagent'),params=(name)=>({agent:'worker',name,task:'task',cwd:dir,...(process.env.STRUCTURED==='1'?{outputSchema:'{"type":"object"}'}:{})});
          const a=await spawn.execute('a',params('old'),undefined,undefined,ctx);await waitFile('ready1');const old=__test__.runningSubagents.get(a.details.id);
          const b=await spawn.execute('b',params('new'),undefined,undefined,ctx);await waitFile('ready2');const replacement=__test__.runningSubagents.get(b.details.id);
          assert.equal(old.id,replacement.id); old.sessionFile=replacement.sessionFile; __test__.runningSubagents.delete(old.id);
          writeFileSync(join(dir,'gate1'),'go\\n'); const deadline=Date.now()+4000;while(old.trackingState!=='retained-uncertain'){if(Date.now()>deadline)throw Error('old completion deadline');await new Promise(r=>setImmediate(r))} await new Promise(r=>setImmediate(r));
          assert.equal(messages.length,0,'superseded watcher must not notify');assert.equal(existsSync(replacement.sessionFile+'.results'),false,'superseded watcher must not create result artifacts');
          __test__.runningSubagents.set(old.id,replacement);const done=new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(Error('replacement result deadline')),8000);notify=m=>{clearTimeout(t);resolve(m)}});
          writeFileSync(join(dir,'gate2'),'go\\n');const result=await done;assert.equal(result.details.name,'new');assert.equal(messages.length,1);assert.ok(existsSync(result.details.resultRef));await handlers.get('session_shutdown')({},ctx);
        `;
        execFileSync(process.execPath,['--input-type=module','-e',script],{timeout:20000,encoding:'utf8',env:{PATH:`${bin}:/usr/bin:/bin`,FIXTURE_DIR:dir,HOME:dir,PI_CODING_AGENT_DIR:config,PI_SUBAGENT_MUX:'tmux',PI_SUBAGENT_SHELL_READY_DELAY_MS:'0',TMUX:'fixture',TMUX_PANE:'%parent',REX_BLOCK:'',STRUCTURED:structured?'1':'0'}});
      } finally { rmSync(dir,{recursive:true,force:true}); }
    }
  });
  it("exercises public structured launch, publication, resume and publication with fake backend", () => {
    const dir = createTestDir();
    try {
      const bin = join(dir, "bin"), config = join(dir, "config"), agents = join(config, "agents");
      mkdirSync(bin); mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, "worker.md"), '---\nname: worker\ntools: read\nauto-exit: true\n---\nWorker identity\n');
      writeFileSync(join(bin, "tmux"), '#!/bin/sh\ncase "$1" in split-window) echo launch >> "$FIXTURE_DIR/launches"; echo "%fixture";; send-keys|kill-pane|select-layout|capture-pane) :;; *) exit 1;; esac\n', { mode: 0o755 });
      const extensionUrl = new URL("../pi-extension/subagents/index.ts", import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict';
        import { mkdirSync, writeFileSync, appendFileSync, readFileSync, symlinkSync, chmodSync, linkSync, unlinkSync } from 'node:fs';
        import { join, basename, dirname } from 'node:path';
        import extension from ${JSON.stringify(extensionUrl)};
        import { registerName, readNameRegistry } from ${JSON.stringify(new URL('../pi-extension/subagents/session.ts', import.meta.url).href)};
        const dir = process.env.FIXTURE_DIR, sd = join(dir, 'sessions'), parent = join(sd, 'parent.jsonl');
        mkdirSync(sd, {recursive:true}); writeFileSync(parent, JSON.stringify({type:'session',id:'parent'})+'\\n');
        const tools=[], handlers=new Map(), messages=[]; let notify;
        const pi={on(n,f){handlers.set(n,f)},registerTool(t){tools.push(t)},registerCommand(){},registerMessageRenderer(){},sendUserMessage(){},sendMessage(m){messages.push(m);notify?.()}};
        extension(pi);
        const ctx={cwd:dir,sessionManager:{getSessionDir:()=>sd,getSessionId:()=> 'parent',getSessionFile:()=>parent},ui:{setWidget(){}}};
        const waitFor = async n => { const deadline=Date.now()+8000; while(messages.length<n){if(Date.now()>deadline)throw Error('notification deadline'); await Promise.race([new Promise(r=>notify=r),new Promise(r=>setTimeout(r,100))]);} };
        try {
          const spawn=tools.find(t=>t.name==='subagent'), message=tools.find(t=>t.name==='subagent_message');
          await assert.rejects(spawn.execute('bad',{agent:'worker',name:'bad',task:'task',outputSchema:'{'},undefined,undefined,ctx), /schema preparation invalid/);
          const started=await spawn.execute('start',{agent:'worker',name:'worker',task:'task',cwd:dir,outputSchema:'{\"type\":\"object\"}'},undefined,undefined,ctx);
          assert.equal(started.details.status,'started'); const session=started.details.sessionFile;
          const entry = text => JSON.stringify({type:'message',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text}]}})+'\\n';
          writeFileSync(session,JSON.stringify({type:'session',version:3,id:'child',cwd:dir})+'\\n'+entry('{\"a\":1}'));
          writeFileSync(session+'.exit',JSON.stringify({type:'done'})); await waitFor(1);
          let result=JSON.parse(readFileSync(messages[0].details.resultRef,'utf8')); assert.equal(result.version,2); assert.equal(result.verification.status,'valid');
          writeFileSync(join(process.env.PI_CODING_AGENT_DIR,'agents','worker.md'),'changed profile');
          const other=join(dir,'other'); mkdirSync(other); ctx.cwd=other;
          const registry=join(sd,'artifacts','parent'), original=readNameRegistry(registry).worker;
          const alias=join(dir,'session-alias'); symlinkSync(dirname(session),alias);
          registerName(registry,'alias',{...original,sessionFile:join(alias,basename(session))});
          const loadout=session+'.loadout.json', hard=loadout+'.hard', raw=readFileSync(loadout,'utf8');
          const count=()=>readFileSync(join(dir,'launches'),'utf8').trim().split('\\n').length;
          const before=count(), stripped=JSON.parse(raw); delete stripped.structuredOutput;
          writeFileSync(loadout,JSON.stringify(stripped)); chmodSync(loadout,0o644);
          const unsafe=await message.execute('unsafe',{name:'worker',message:'follow up'},undefined,undefined,ctx);
          assert.notEqual(unsafe.details.status,'started'); assert.equal(count(),before);
          writeFileSync(loadout,raw); chmodSync(loadout,0o600); linkSync(loadout,hard);
          const linked=await message.execute('linked',{name:'worker',message:'follow up'},undefined,undefined,ctx);
          assert.notEqual(linked.details.status,'started'); assert.equal(count(),before); unlinkSync(hard);
          const resumed=await message.execute('resume',{name:'worker',message:'follow up'},undefined,undefined,ctx); assert.equal(resumed.details.status,'started');
          // This fake launched Pi has no receiver: an alias must not silently
          // fall back to terminal injection or start a second writer.
          await assert.rejects(message.execute('alias',{name:'alias',message:'follow up'},undefined,undefined,ctx),/Native delivery.*No terminal fallback/);
          assert.equal(count(),before+1);
          const script=readFileSync(resumed.details.launchScriptFile,'utf8');
          assert.ok(script.includes('cd '+dir+' ') || script.includes('cd \\''+dir+'\\'')); assert.match(script,/--no-extensions/); assert.match(script,/--tools/); assert.match(script,/read,ask_question/);
          appendFileSync(session,entry('[]')); writeFileSync(session+'.exit',JSON.stringify({type:'done'})); await waitFor(2);
          result=JSON.parse(readFileSync(messages[1].details.resultRef,'utf8')); assert.equal(result.version,2); assert.equal(result.verification.status,'invalid'); assert.equal(result.resumed,true);
          const next=await message.execute('resume2',{name:'alias',message:'correct it'},undefined,undefined,ctx); assert.equal(next.details.status,'started',JSON.stringify(next)); assert.equal(count(),before+2);
          appendFileSync(session,entry('{\"a\":2}')); writeFileSync(session+'.exit',JSON.stringify({type:'done'})); await waitFor(3);
          result=JSON.parse(readFileSync(messages[2].details.resultRef,'utf8')); assert.equal(result.verification.status,'valid'); assert.equal(result.resumed,true);
          writeFileSync(session+'.structured-output.json','{}');
          await assert.rejects(message.execute('bad-resume',{name:'worker',message:'follow up'},undefined,undefined,ctx),/invalid|digest|identity/i);
          assert.equal(messages.length,3);
        } finally { await handlers.get('session_shutdown')?.({},ctx); }
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 20000, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, FIXTURE_DIR: dir, HOME: dir, PI_CODING_AGENT_DIR: config, PI_SUBAGENT_MUX: "tmux", PI_SUBAGENT_SHELL_READY_DELAY_MS: "0", TMUX: "fixture", TMUX_PANE: "%parent", REX_BLOCK: "" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("returns the launch script receipt after native resume dispatch", () => {
    const dir = mkdtempSync(join(tmpdir(), "resume-tool-path-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const tmux = join(bin, "tmux");
      writeFileSync(tmux, `#!/bin/sh\ncase "$1" in\n  split-window) echo '%fixture' ;;\n  send-keys|kill-pane|select-layout) : ;;\n  capture-pane) echo '__SUBAGENT_DONE_0__' ;;\n  *) echo "unexpected tmux command: $1" >&2; exit 1 ;;\nesac\n`, { mode: 0o755 });
      const extensionUrl = new URL("../pi-extension/subagents/index.ts", import.meta.url).href;
      const sessionUrl = new URL("../pi-extension/subagents/session.ts", import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict';
        import { mkdirSync, writeFileSync, existsSync, readFileSync, chmodSync } from 'node:fs';
        import { join } from 'node:path';
        import extension from ${JSON.stringify(extensionUrl)};
        import { registerName, readNameRegistry, writeSubagentLoadout } from ${JSON.stringify(sessionUrl)};
        const dir = process.env.FIXTURE_DIR;
        const sessionDir = join(dir, 'sessions');
        const artifactDir = join(sessionDir, 'artifacts', 'parent');
        const session = join(sessionDir, 'child.jsonl');
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(session, JSON.stringify({type:'session', version:3, id:'child-id', cwd:dir}) + '\\n');
        writeFileSync(session + '.exit', JSON.stringify({type:'done'}));
        writeSubagentLoadout(session, {agent:'worker', toolAllowlist:'read', model:null, thinking:null, systemPromptMode:null, identity:null, spawnable:null, autoExit:true, cwd:dir, agentDir:process.env.PI_CODING_AGENT_DIR});
        chmodSync(session + '.loadout.json', 0o644);
        registerName(artifactDir, 'worker', {sessionFile:session, sessionId:'child-id'});
        assert.equal(readNameRegistry(artifactDir).worker.sessionFile, session);
        const tools = [];
        const handlers = new Map();
        const pi = { on(name, fn) { handlers.set(name, fn); }, registerTool(tool) { tools.push(tool); }, registerCommand() {}, registerMessageRenderer() {}, sendMessage() {}, sendUserMessage() {} };
        extension(pi);
        const ctx = { sessionManager: { getSessionDir: () => sessionDir, getSessionId: () => 'parent' } };
        try {
          const tool = tools.find(t => t.name === 'subagent_message');
          assert.ok(tool);
          const result = await tool.execute('call', {name:'worker', message:'follow up'}, undefined, undefined, ctx);
          assert.equal(result.details.status, 'started');
          assert.equal(result.details.name, 'worker');
          assert.equal(result.details.sessionId, 'child-id');
          assert.equal(result.details.sessionFile, session);
          assert.ok(existsSync(result.details.launchScriptFile));
          assert.match(readFileSync(result.details.launchScriptFile, 'utf8'), /pi --session/);
        } finally {
          await handlers.get('session_shutdown')?.({}, ctx);
        }
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        timeout: 5000,
        encoding: "utf8",
        env: { ...Object.fromEntries(Object.keys(process.env).filter(key => key !== "__CF_USER_TEXT_ENCODING").map(key => [key, process.env[key]])), PATH: `${bin}:/usr/bin:/bin`, FIXTURE_DIR: dir, HOME: dir, PI_CODING_AGENT_DIR: join(dir, "config"), PI_SUBAGENT_MUX: "tmux", PI_SUBAGENT_SHELL_READY_DELAY_MS: "0", TMUX: "fixture", TMUX_PANE: "%parent", REX_BLOCK: "" },
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("resumeSubagent characterization", () => {
  function fixture(backend: "rex" | "tmux" = "rex") {
    const dir = mkdtempSync(join(tmpdir(), "resume-characterization-"));
    const session = join(dir, "session.jsonl");
    const artifacts = join(dir, "artifacts");
    const root = join(dir, "extension");
    mkdirSync(root);
    writeFileSync(join(root, "custom.ts"), "");
    writeFileSync(session, '{"type":"session"}\n{"type":"message"}\n');
    const loadout: SubagentLoadout = { agent: "worker", toolAllowlist: "read,custom", model: "provider/model", thinking: "high", systemPromptMode: "replace", identity: "identity text", spawnable: ["scout"], autoExit: false, cwd: dir, agentDir: join(dir, "config") };
    writeSubagentLoadout(session, loadout);
    const request = { name: "Test Worker", message: "follow up task", sessionFile: session, loadout: readSubagentLoadout(session)!, id: "attempt", startTime: 1234 };
    const events: string[] = [];
    let command = "";
    let options: any;
    let registered: any;
    const deps: Parameters<typeof resume>[2] = {
      configuration: {
        getArtifactDir: () => { events.push("artifact"); return artifacts; },
        getToolExtensionPath: (tool) => tool === "custom" ? join(root, "custom.ts") : undefined,
      },
      backend: {
        getMuxBackend: () => { events.push("backend"); return backend; },
        createSurface: () => { events.push("create"); return "shell"; },
        sendLongCommand: (surface, cmd, opts) => { events.push(`send:${surface}`); command = cmd; options = opts; },
        spawnSurfaceOnePhase: (_name, cmd, opts) => { events.push("spawn"); command = cmd; options = opts; return "rex"; },
      },
      waitForShell: async () => { events.push("wait"); },
      register: (r) => { events.push("register"); registered = r; },
      subagentsDir: root,
    };
    const ctx = { sessionManager: { getSessionId: () => "parent", getSessionDir: () => dir } };
    return { dir, session, artifacts, root, request, events, deps, ctx, command: () => command, options: () => options, registered: () => registered, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("guards concurrent production resumes across aliases and retains uncertain dispatch", async () => {
    const { createResumeSessionGuard } = await import("../pi-extension/subagents/resume.ts");
    const f = fixture("tmux"), other = fixture("tmux"), guard = createResumeSessionGuard();
    const alias = join(f.dir, "alias"); symlinkSync(f.dir, alias);
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.deps.waitForShell = async () => { entered(); await blocked; };
    const runGuarded = (request: typeof f.request, deps: typeof f.deps, ctx: typeof f.ctx) =>
      guard.run(request.sessionFile, markBackendUncertain => resume(request, ctx, { ...deps, markBackendUncertain }));
    try {
      const first = runGuarded(f.request, f.deps, f.ctx);
      await started;
      await assert.rejects(runGuarded({ ...f.request, sessionFile: join(alias, "session.jsonl") }, f.deps, f.ctx), /busy|uncertain/i);
      await runGuarded(other.request, other.deps, other.ctx);
      assert.equal(f.events.filter(e => e === "create").length, 1);
      assert.equal(other.events.filter(e => e === "create").length, 1);
      release(); await first;
      f.deps.backend.createSurface = () => { throw new Error("uncertain dispatch"); };
      await assert.rejects(runGuarded(f.request, f.deps, f.ctx), /uncertain/i);
      await assert.rejects(runGuarded(f.request, f.deps, f.ctx), /busy|uncertain/i);
    } finally { release(); f.cleanup(); other.cleanup(); }
  });

  it("rejects resume boundary read failure before any dispatch even if a later read succeeds", async () => {
    const f = fixture(); const original = fs.readFileSync; let failed = false;
    try {
      fs.readFileSync = ((path: any, ...args: any[]) => { if (String(path) === f.session && !failed) { failed = true; throw Object.assign(new Error("injected"), { code: "EIO" }); } return (original as any)(path, ...args); }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      await assert.rejects(resume(f.request, f.ctx, f.deps), /injected/);
      assert.equal(countSessionEntryLines(f.session), 2); assert.deepEqual(f.events, []); assert.equal(f.registered(), undefined);
    } finally { fs.readFileSync = original; syncBuiltinESMExports(); f.cleanup(); }
  });

  it("preserves retained agent identity when claiming a resumed correlated question", async () => {
    const f = fixture();
    const { startNativeReceiver, publishQuestionNotification, claimQuestionNotification } = await import("../pi-extension/subagents/native-messaging.ts");
    let receiver: ReturnType<typeof startNativeReceiver> | undefined;
    let verified = false;
    try {
      const { running } = await resume(f.request, f.ctx, f.deps);
      receiver = startNativeReceiver({ sessionFile: running.sessionFile, attempt: running.id, send: () => assert.fail("No reply was sent"), onError: error => { throw error; } });
      const question = receiver.askQuestion({ name: running.name, agent: f.request.loadout.agent!, question: "Which marker should I return?" });
      publishQuestionNotification(question);
      const notification = claimQuestionNotification(running.sessionFile, running.id, running.name, running.agent);
      assert.equal(notification?.questionId, question.questionId);
      assert.equal(running.agent, f.request.loadout.agent);
      assert.strictEqual(f.registered(), running);
      verified = true;
    } finally { receiver?.stop(); if (verified) f.cleanup(); }
  });

  it("replays restricted snapshot and captures boundary before dispatch append", async () => {
    const f = fixture();
    try {
      const spawn = f.deps.backend.spawnSurfaceOnePhase;
      f.deps.backend.spawnSurfaceOnePhase = (...args) => { appendFileSync(f.session, '{"type":"message"}\n'); return spawn(...args); };
      const { running, entryCountBefore } = await resume(f.request, f.ctx, f.deps);
      assert.equal(entryCountBefore, 2);
      assert.equal(countSessionEntryLines(f.session), 3);
      assert.deepEqual(f.events, ["backend", "artifact", "spawn", "register"]);
      assert.strictEqual(f.registered(), running);
      assert.equal(running.parentSessionId, "parent");
      assert.ok(!f.command().includes("subagent_status"));
      assert.deepEqual({ id: running.id, name: running.name, task: running.task, startTime: running.startTime, sessionFile: running.sessionFile, surface: running.surface, interactive: running.interactive, onePhase: running.onePhase }, { id: "attempt", name: "Test Worker", task: "follow up task", startTime: 1234, sessionFile: f.session, surface: "rex", interactive: false, onePhase: true });
      const cmd = f.command();
      for (const part of [`cd ${shellEscape(f.dir)} &&`, `PI_CODING_AGENT_DIR=${shellEscape(f.request.loadout.agentDir!)}`, `PI_SUBAGENT_ALLOWED=${shellEscape("scout")}`, `PI_SUBAGENT_AGENT=${shellEscape("worker")}`, "PI_SUBAGENT_AUTO_EXIT=1", `PI_SUBAGENT_SESSION=${shellEscape(f.session)}`, `PI_SUBAGENT_ID=${shellEscape("attempt")}`, `PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(running.activityFile!)}`, `pi --session ${shellEscape(f.session)} -e ${shellEscape(join(f.root, "subagent-done.ts"))}`, `--model ${shellEscape("provider/model:high")}`, `--no-extensions --tools ${shellEscape("read,custom")}`, `-e ${shellEscape(join(f.root, "custom.ts"))}`]) assert.ok(cmd.includes(part), part);
      assert.ok(!cmd.includes("PI_SUBAGENT_SURFACE"));
      assert.ok(cmd.endsWith("; code=$?; echo '__SUBAGENT_DONE_'$code'__'; exit $code"));
      const msg = join(f.artifacts, "subagent-resume", readdirSync(join(f.artifacts, "subagent-resume"))[0]);
      const identity = join(f.artifacts, "context", readdirSync(join(f.artifacts, "context"))[0]);
      assert.equal(readFileSync(msg, "utf8"), f.request.message);
      assert.equal(readFileSync(identity, "utf8"), "identity text");
      assert.ok(cmd.includes(shellEscape(`@${msg}`)));
      assert.ok(cmd.includes(`--system-prompt ${shellEscape(identity)}`));
      assert.equal(f.options().scriptPath, running.launchScriptFile);
      assert.ok(f.options().scriptPreamble.includes(`# Resume message file: ${msg}`));
    } finally { f.cleanup(); }
  });

  it("gates registration for retained unrestricted and explicitly granted snapshots", async () => {
    for (const allowlist of [null, "read,subagent_status"] as const) {
      const f = fixture();
      try {
        f.request.loadout.toolAllowlist = allowlist;
        await resume(f.request, f.ctx, f.deps);
        assert.equal(statusRegistrationFromCommand(f.command()), allowlist !== null);
        assert.match(f.command(), new RegExp(`PI_SUBAGENT_STATUS_ALLOWED=${allowlist ? 1 : 0}(?: |$)`));
        if (allowlist === null) assert.ok(!f.command().includes("--no-extensions"));
      } finally { f.cleanup(); }
    }
  });

  it("replays an old fanout snapshot without granting status", async () => {
    const f = fixture();
    try {
      const oldTools = "read,subagent,subagent_message,subagents_list,ask_question";
      f.request.loadout.toolAllowlist = oldTools;
      writeSubagentLoadout(f.session, f.request.loadout);
      f.request.loadout = readSubagentLoadout(f.session)!;
      f.deps.configuration.getToolExtensionPath = (tool) => ["subagent", "subagent_message", "subagents_list", "ask_question"].includes(tool) ? join(f.root, "custom.ts") : undefined;
      await resume(f.request, f.ctx, f.deps);
      const cmd = f.command();
      assert.ok(cmd.includes(`--no-extensions --tools ${shellEscape(oldTools)} `));
      assert.ok(cmd.includes(`-e ${shellEscape(join(f.root, "custom.ts"))}`));
      assert.ok(!cmd.includes("subagent_status"));
      assert.ok(!cmd.includes("subagent_stop"));
      assert.equal(statusRegistrationFromCommand(cmd), false);
    } finally { f.cleanup(); }
  });

  it("replays unrestricted null cwd and config fallback in two-phase shell", async () => {
    const f = fixture("tmux");
    const old = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = join(f.dir, "fallback");
      Object.assign(f.request.loadout, { agent: null, agentDir: null, cwd: null, toolAllowlist: null, model: null, identity: null, spawnable: null });
      const { running } = await resume(f.request, f.ctx, f.deps);
      assert.deepEqual(f.events, ["backend", "create", "wait", "artifact", "send:shell", "register"]);
      assert.strictEqual(f.registered(), running);
      assert.equal(running.surface, "shell");
      assert.equal(running.onePhase, false);
      const cmd = f.command();
      assert.ok(cmd.startsWith(`PI_CODING_AGENT_DIR=${shellEscape(process.env.PI_CODING_AGENT_DIR)} `));
      for (const absent of ["cd ", "PI_SUBAGENT_AGENT=", "PI_SUBAGENT_ALLOWED=", "PI_SUBAGENT_SURFACE=", "--no-extensions", "--tools", "--model", "--system-prompt"]) assert.ok(!cmd.includes(absent), absent);
      assert.ok(cmd.endsWith("; echo '__SUBAGENT_DONE_'$?'__'"));
      delete process.env.PI_CODING_AGENT_DIR;
      await resume(f.request, f.ctx, f.deps);
      assert.ok(!f.command().includes("PI_CODING_AGENT_DIR="));
    } finally { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; f.cleanup(); }
  });

  it("preserves actual artifact write failure and Rex dispatch failure", async () => {
    for (const failure of ["artifact-write", "rex-dispatch"] as const) {
      const f = fixture();
      const error = new Error("spawn failed");
      try {
        if (failure === "artifact-write") {
          mkdirSync(f.artifacts);
          writeFileSync(join(f.artifacts, "context"), "blocks identity directory");
        } else {
          f.deps.backend.spawnSurfaceOnePhase = () => { f.events.push("spawn"); throw error; };
        }
        await assert.rejects(resume(f.request, f.ctx, f.deps), failure === "artifact-write" ? /EEXIST|ENOTDIR/ : (e: unknown) => e === error);
        assert.deepEqual(f.events, failure === "artifact-write" ? ["backend", "artifact"] : ["backend", "artifact", "spawn"]);
        assert.equal(f.registered(), undefined);
        assert.equal(existsSync(join(f.artifacts, "subagent-resume")), failure === "rex-dispatch");
      } finally { f.cleanup(); }
    }
  });

  it("preserves failure order and partial artifacts without cleanup", async () => {
    for (const failure of ["wait", "artifact", "dispatch", "register"] as const) {
      const f = fixture("tmux");
      const error = new Error(`${failure} failed`);
      try {
        if (failure === "wait") f.deps.waitForShell = async () => { f.events.push("wait"); throw error; };
        if (failure === "artifact") f.deps.configuration.getArtifactDir = () => { f.events.push("artifact"); throw error; };
        if (failure === "dispatch") f.deps.backend.sendLongCommand = () => { f.events.push("send:shell"); throw error; };
        if (failure === "register") f.deps.register = () => { f.events.push("register"); throw error; };
        await assert.rejects(resume(f.request, f.ctx, f.deps), (e: unknown) => e === error);
        const expected = ["backend", "create", "wait", "artifact", "send:shell", "register"];
        assert.deepEqual(f.events, expected.slice(0, { wait: 3, artifact: 4, dispatch: 5, register: 6 }[failure]));
        assert.equal(existsSync(join(f.artifacts, "subagent-resume")), failure === "dispatch" || failure === "register");
        if (failure === "dispatch" || failure === "register") assert.equal(readFileSync(join(f.artifacts, "subagent-resume", readdirSync(join(f.artifacts, "subagent-resume"))[0]), "utf8"), f.request.message);
        assert.equal(f.registered(), undefined);
      } finally { f.cleanup(); }
    }
  });
});

describe("launchSubagent characterization", () => {
  function fixture(defs: any = {}, backend = "rex") {
    const dir = mkdtempSync(join(tmpdir(), "launch-characterization-"));
    const agentDir = join(dir, "config");
    const sessions = join(dir, "sessions");
    const artifacts = join(dir, "artifacts");
    const root = join(dir, "extension");
    for (const path of [agentDir, sessions, root]) mkdirSync(path, { recursive: true });
    const parent = join(dir, "parent.jsonl");
    writeFileSync(parent, JSON.stringify({ type: "session", version: 3, id: "parent", cwd: dir }) + "\n" + JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "assistant", content: "parent message" } }) + "\n" + JSON.stringify({ type: "message", id: "m2", parentId: "m1", message: { role: "user", content: "launch request" } }) + "\n");
    const events: string[] = [];
    let command = "";
    let dispatchedSurface = "";
    let registered: Parameters<Parameters<typeof launchSubagent>[3]["register"]>[0] | undefined;
    const deps: Parameters<typeof launchSubagent>[3] = {
      configuration: {
        loadAgentDefaults: () => { events.push("defaults"); return defs; },
        resolveSubagentPaths: () => { events.push("paths"); return { effectiveCwd: dir, localAgentDir: agentDir, effectiveAgentDir: agentDir }; },
        getArtifactDir: () => { events.push("artifact-dir"); return artifacts; },
        getDefaultSessionDirFor: () => { events.push("session-dir"); return sessions; },
        getToolExtensionPath: (tool) => tool === "custom" ? join(root, "custom.ts") : undefined,
      },
      backend: {
        getMuxBackend: () => { events.push("backend"); return backend as any; },
        createSurface: () => { events.push("create"); return "shell-surface"; },
        sendLongCommand: (surface, cmd) => { events.push("send"); dispatchedSurface = surface; command = cmd; },
        spawnSurfaceOnePhase: (_name, cmd) => { events.push("spawn"); command = cmd; dispatchedSurface = "rex-surface"; return dispatchedSurface; },
      },
      waitForShell: async () => { events.push("wait"); },
      register: (running) => { events.push("register"); registered = running; },
      subagentsDir: root,
    };
    const params = { agent: "fixture", name: "Test worker", task: "do the task" };
    const ctx = { cwd: dir, sessionManager: { getSessionFile: () => parent, getSessionId: () => "parent", getSessionDir: () => dir } };
    return { dir, agentDir, sessions, artifacts, root, parent, events, deps, params, ctx, command: () => command, surface: () => dispatchedSurface, registered: () => registered, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  for (const finding of ["R1 sidecar fence", "R2 session identity", "R3 review extension"]) it(`B2 correction ${finding}`, async () => {
    const f = fixture({ tools: "read", autoExit: true, sessionMode: "lineage-only" }, "rex"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "source"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir });
      f.deps.registerWorkspace = () => {};
      const first = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "feature" } }, f.ctx, undefined, f.deps);
      const loadout = readSubagentLoadout(first.sessionFile, true)!;
      const spawnCount = () => f.events.filter(x => x === "spawn" || x === "create").length;
      const before = spawnCount();
      if (!finding.startsWith("R1")) (await import("../pi-extension/subagents/workspace-lifecycle.ts")).releaseWorkspaceClaim(first.workspaceClaim!);
      if (finding.startsWith("R1")) {
        unlinkSync(`${first.sessionFile}.workspace.json`);
        const { workspace: _, ...unmarked } = loadout;
        await assert.rejects(resume({ name: first.name, message: "continue", sessionFile: first.sessionFile, loadout: unmarked, id: "bypass", startTime: Date.now() }, f.ctx, f.deps), /managed workspace/i);
      } else if (finding.startsWith("R2")) {
        const saved = readFileSync(first.sessionFile, "utf8");
        for (const replacement of [null, "not json\n", saved.replace(/"id":"[^"]+"/, '"id":"substituted"')]) {
          if (replacement === null) unlinkSync(first.sessionFile); else writeFileSync(first.sessionFile, replacement);
          await assert.rejects(resume({ name: first.name, message: "continue", sessionFile: first.sessionFile, loadout, id: "bad-header", startTime: Date.now() }, f.ctx, f.deps), /session/i);
        }
      } else {
        const custom = join(f.root, "question.ts"); writeFileSync(custom, "export default {};");
        f.deps.configuration.getToolExtensionPath = tool => tool === "ask_question" ? custom : undefined;
        await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "feature", access: "review" } }, f.ctx, undefined, f.deps), /review.*extension/i);
      }
      assert.equal(spawnCount(), before);
    } finally { f.cleanup(); }
  });

  it("B2 managed standalone pins the SDK session header before dispatch and resumes it", async () => {
    const f = fixture({ tools: "read", autoExit: true }, "rex"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "source"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir }); f.deps.registerWorkspace = () => {};
      const first = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "standalone" } }, f.ctx, undefined, f.deps);
      const header = JSON.parse(readFileSync(first.sessionFile, "utf8").split("\n")[0]);
      const { SessionManager } = await import("@mariozechner/pi-coding-agent");
      assert.equal(SessionManager.open(first.sessionFile).getSessionId(), header.id);
      assert.equal(header.cwd, first.workspace!.path); assert.equal(header.parentSession, undefined);
      (await import("../pi-extension/subagents/workspace-lifecycle.ts")).releaseWorkspaceClaim(first.workspaceClaim!);
      const resumed = await resume({ name: first.name, message: "continue", sessionFile: first.sessionFile, loadout: readSubagentLoadout(first.sessionFile, true)!, id: "standalone-resume", startTime: Date.now() }, f.ctx, f.deps);
      assert.equal(resumed.running.workspace?.path, first.workspace!.path);
      (await import("../pi-extension/subagents/workspace-lifecycle.ts")).releaseWorkspaceClaim(resumed.running.workspaceClaim!);
    } finally { f.cleanup(); }
  });

  it("B4 advisory host-check observations distinguish matching, stale, changed, unavailable and historical results", async () => {
    const { releaseWorkspaceClaim, acquireNamedWorkspace } = await import("../pi-extension/subagents/workspace-lifecycle.ts");
    const { runHostCheck, inspectHostCheck, readHostCheckRecord } = await import("../pi-extension/subagents/host-checks.ts");
    const f = fixture({ tools: "read", autoExit: true, sessionMode: "lineage-only" }, "rex"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(repo, "file"), "source"); writeFileSync(join(repo, ".gitignore"), "ignored\n"); git("add", "."); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
    f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir }); f.deps.registerWorkspace = () => {};
    const first = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "feature" } }, f.ctx, undefined, f.deps); releaseWorkspaceClaim(first.workspaceClaim!);
    const path = first.workspace!.path; mkdirSync(join(repo, ".pi"));
    const config = (script: string) => writeFileSync(join(repo, ".pi", "subagent-checks.json"), JSON.stringify({ version: 1, checks: { unit: { command: [process.execPath, "-e", script], cwd: ".", timeoutMs: 3000 } } }));
    const ctx = { cwd: repo, isProjectTrusted: () => true }, run = () => runHostCheck({ ctx, workspace: "feature", check: "unit" });
    const status = (r: any) => inspectHostCheck({ ctx, workspace: "feature", attempt: r.attempt });
    config("process.exit(0)"); const mock = createMockExtensionApi(); subagentsModule.default(mock.api);
    const checkTool = mock.registeredTools.find(t => t.name === "subagent_check"), tool = mock.registeredTools.find(t => t.name === "subagent_check_status"); assert.ok(checkTool); assert.ok(tool);
    const checkResult = await checkTool.execute("check", { workspace: "feature", check: "unit" }, undefined, undefined, ctx); const passed = checkResult.details; assert.equal(passed.outcome, "passed");
    const selector = /Check attempt: ([a-f0-9]{32})(?:[;.\s]|$)/.exec(checkResult.content[0].text)?.[1]; assert.ok(selector, "check content must expose the raw check attempt"); assert.equal(selector, passed.attempt);
    assert.ok(checkResult.content[0].text.includes(passed.recordPath)); assert.ok(checkResult.content[0].text.includes(passed.logPath)); assert.match(checkResult.content[0].text, /historical execution, not current freshness, agent completion, or integration/);
    assert.match(tool.parameters.properties.attempt.description, /raw.*32.*lowercase.*hex/i); assert.match(tool.parameters.properties.attempt.description, /not.*child.*check-.*path/i);
    assert.equal(status(passed).freshness.status, "observed-match"); assert.match(status(passed).freshness.advisory, /cooperative.*not an atomic snapshot/);
    const toolResult = await tool.execute("check-status", { workspace: "feature", attempt: selector }, undefined, undefined, ctx); assert.equal(toolResult.details.freshness.status, "observed-match"); assert.match(toolResult.content[0].text, /Advisory cooperative/);
    const previousChild = process.env.PI_SUBAGENT; try { process.env.PI_SUBAGENT = "1"; const child = createMockExtensionApi(); subagentsModule.default(child.api); assert.equal(child.registeredTools.some(t => t.name === "subagent_check_status"), false); } finally { restoreEnvVar("PI_SUBAGENT", previousChild); }
    for (const name of ["file", "untracked", "ignored"]) {
      const p = join(path, name), original = name === "file" ? readFileSync(p) : null; writeFileSync(p, "changed"); assert.equal(status(passed).freshness.status, "stale");
      if (original) writeFileSync(p, original); else unlinkSync(p); assert.equal(status(passed).freshness.status, "observed-match");
    }
    chmodSync(join(path, "file"), 0o755); assert.equal(status(passed).freshness.status, "stale"); chmodSync(join(path, "file"), 0o644); assert.equal(status(passed).freshness.status, "observed-match");
    config("process.exit(7)"); assert.equal(status(passed).freshness.status, "stale"); const failed = await run(); assert.equal(failed.outcome, "failed"); assert.equal(status(failed).freshness.status, "observed-match");
    execFileSync("git", ["add", "file"], { cwd: path, timeout: 15000, stdio: "pipe" });
    writeFileSync(join(path, "file"), "staged"); execFileSync("git", ["add", "file"], { cwd: path, timeout: 15000, stdio: "pipe" }); writeFileSync(join(path, "file"), "source"); assert.equal(status(failed).freshness.status, "stale");
    config("require('fs').writeFileSync('file','modified')"); const changed = await run(); assert.equal(changed.outcome, "passed"); assert.equal(status(changed).freshness.status, "changed-during-check");
    config("process.exit(0)"); symlinkSync("file", join(path, "link")); const unsupported = await run(); assert.equal(unsupported.outcome, "passed"); assert.equal(status(unsupported).freshness.status, "unavailable"); unlinkSync(join(path, "link"));
    const largePath = join(path, "large"); writeFileSync(largePath, ""); fs.truncateSync(largePath, 104857601); const large = await run(); assert.equal(large.outcome, "passed"); assert.equal(status(large).freshness.status, "unavailable"); unlinkSync(largePath);
    const fifo = join(path, "fifo"); execFileSync("/usr/bin/mkfifo", [fifo], { timeout: 5000 }); const special = await run(); assert.equal(special.outcome, "passed"); assert.equal(status(special).freshness.status, "unavailable"); unlinkSync(fifo);
    const { observeWorkspace } = await import("../pi-extension/subagents/workspace-observation.ts"); const target = join(path, "file"), inode = statSync(target).ino, originalRead = fs.readSync; let modified = false;
    try { (fs as any).readSync = function(fd: number, ...args: any[]) { const n = (originalRead as any)(fd, ...args); if (!modified && fstatSync(fd).ino === inode) { modified = true; writeFileSync(target, "changed while sampling"); } return n; }; syncBuiltinESMExports(); assert.equal(observeWorkspace(path).state, "unavailable"); assert.equal(modified, true); } finally { (fs as any).readSync = originalRead; syncBuiltinESMExports(); }
    const headCheck = await run(); assert.equal(status(headCheck).freshness.status, "observed-match"); execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "new head"], { cwd: path, timeout: 15000, stdio: "pipe" }); assert.equal(status(headCheck).freshness.status, "stale");
    const held = acquireNamedWorkspace({ cwd: repo, name: "feature", access: "write", attempt: "a".repeat(32), session: join(repo, ".held-b4") });
    try { assert.equal(status(passed).freshness.status, "unavailable"); assert.equal(status(passed).outcome, "passed"); } finally { releaseWorkspaceClaim(held.claim); }
    const saved = readFileSync(passed.recordPath, "utf8"), original = JSON.parse(saved); const legacy = { ...original, version: 1 }; delete legacy.observations; writeFileSync(passed.recordPath, JSON.stringify(legacy)); assert.equal(status(passed).freshness.status, "unavailable");
    writeFileSync(passed.recordPath, JSON.stringify({ ...original, observations: { ...original.observations, policy: { version: 99 } } })); assert.throws(() => readHostCheckRecord(passed.recordPath), /observation metadata/); writeFileSync(passed.recordPath, saved);
    const forged = { ...original, observations: { ...original.observations, after: null, afterConfig: null } }; writeFileSync(passed.recordPath, JSON.stringify(forged));
    assert.throws(() => readHostCheckRecord(passed.recordPath), /observation metadata/);
    const uncertain = { ...forged, outcome: "uncertain", cleanup: "uncertain" }; writeFileSync(passed.recordPath, JSON.stringify(uncertain)); assert.equal(readHostCheckRecord(passed.recordPath).outcome, "uncertain");
    const runningWithAfter = { ...original, outcome: "running", pid: null, commandPid: null, exitCode: null, signal: null, durationMs: null, execution: "not-started", cleanup: "pending" }; writeFileSync(passed.recordPath, JSON.stringify(runningWithAfter)); assert.throws(() => readHostCheckRecord(passed.recordPath), /observation metadata/); writeFileSync(passed.recordPath, saved);
    config("process.exit(0)"); const diagnosticCheck = await run();
    writeFileSync(join(repo, ".pi", "subagent-checks.json"), "{bad"); assert.match(status(diagnosticCheck).freshness.reason, /malformed/i);
    unlinkSync(join(repo, ".pi", "subagent-checks.json")); assert.match(status(diagnosticCheck).freshness.reason, /missing|ENOENT/i);
    config("process.exit(0)"); const originalOpen = fs.openSync, configPath = join(repo, ".pi", "subagent-checks.json");
    try { (fs as any).openSync = function(p: unknown, ...args: any[]) { if (p === configPath) { const e: any = new Error("secret test content"); e.code = "EACCES"; throw e; } return (originalOpen as any)(p, ...args); }; syncBuiltinESMExports(); const diagnostic = status(diagnosticCheck).freshness.reason; assert.match(diagnostic, /permission denied \(EACCES\)/); assert.doesNotMatch(diagnostic, /secret/); } finally { (fs as any).openSync = originalOpen; syncBuiltinESMExports(); }
    config(`require('fs').writeFileSync(${JSON.stringify(join(repo, ".pi", "subagent-checks.json"))},'{bad')`);
    const invalidAfter = await run(); assert.equal(invalidAfter.outcome, "passed"); assert.equal(invalidAfter.observations.afterConfig.state, "unavailable"); assert.match(invalidAfter.observations.afterConfig.reason, /malformed/i); assert.match(status(invalidAfter).freshness.reason, /malformed/i); assert.equal(readHostCheckRecord(invalidAfter.recordPath).outcome, "passed");
    // A static linked branch ref is an unsupported observation dependency, even if it names the same commit.
    const branchRef = join(repo, ".git", "refs", "heads", first.workspace!.branch), outsideRef = join(f.dir, "outside-ref"), savedRef = `${branchRef}.fixture-save`;
    writeFileSync(outsideRef, readFileSync(branchRef)); renameSync(branchRef, savedRef); symlinkSync(outsideRef, branchRef);
    try { assert.equal(observeWorkspace(path).state, "unavailable"); assert.equal(status(diagnosticCheck).freshness.status, "unavailable"); assert.equal(status(diagnosticCheck).outcome, "passed"); } finally { unlinkSync(branchRef); renameSync(savedRef, branchRef); }
    // Retain the entire owned fixture; no deletion relies on process settlement assumptions.
  });

  it("B3 trusted host checks execute against retained dirty work independently of agent completion", async () => {
    const { releaseWorkspaceClaim, acquireNamedWorkspace } = await import("../pi-extension/subagents/workspace-lifecycle.ts");
    const { runHostCheck, readHostCheckRecord } = await import("../pi-extension/subagents/host-checks.ts");
    const f = fixture({ tools: "read", autoExit: true, sessionMode: "lineage-only" }, "rex"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    let claimDir: string | undefined;
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "source"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir }); f.deps.registerWorkspace = () => {};
      const first = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "feature" } }, f.ctx, undefined, f.deps);
      claimDir = first.workspaceClaim!.directory;
      writeFileSync(join(first.workspace!.path, "file"), "dirty"); releaseWorkspaceClaim(first.workspaceClaim!);
      const publicationWorkspace = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "publication" } }, f.ctx, undefined, f.deps); releaseWorkspaceClaim(publicationWorkspace.workspaceClaim!);
      const logWorkspace = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "logfailure" } }, f.ctx, undefined, f.deps); releaseWorkspaceClaim(logWorkspace.workspaceClaim!);
      const startupWorkspace = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "startup" } }, f.ctx, undefined, f.deps); releaseWorkspaceClaim(startupWorkspace.workspaceClaim!);
      const readinessWorkspace = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "readiness" } }, f.ctx, undefined, f.deps); releaseWorkspaceClaim(readinessWorkspace.workspaceClaim!);
      mkdirSync(join(repo, ".pi"));
      const config = (command: string[], cwd = ".", timeoutMs = 3000) => writeFileSync(join(repo, ".pi", "subagent-checks.json"), JSON.stringify({ version: 1, checks: { unit: { command, cwd, timeoutMs } } }));
      const ctx = { cwd: repo, isProjectTrusted: () => true }, run = (extra: any = {}) => runHostCheck({ ctx, workspace: "feature", check: "unit", ...extra });
      const marker = join(f.dir, "trust-executed"); config([process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`]);
      const beforeRefusal = readFileSync(join(claimDir, "state.json"), "utf8"), entriesBefore = readdirSync(claimDir).sort();
      await assert.rejects(run({ ctx: { cwd: repo } }), /trusted project session/);
      await assert.rejects(run({ ctx: { cwd: repo, isProjectTrusted: () => false } }), /trusted project session/);
      await assert.rejects(run({ cwd: f.dir }), /match the current session root/);
      assert.equal(readFileSync(join(claimDir, "state.json"), "utf8"), beforeRefusal); assert.deepEqual(readdirSync(claimDir).sort(), entriesBefore); assert.equal(existsSync(marker), false);
      config([process.execPath, "-e", "if(require('fs').readFileSync('file','utf8')!=='dirty')process.exit(5);console.log('ok')"]);
      const settled = (result: any, outcome: string) => { assert.equal(result.outcome, outcome); assert.equal(readHostCheckRecord(result.recordPath).outcome, outcome); assert.ok(result.pid > 0); assert.equal(JSON.parse(readFileSync(join(claimDir!, "state.json"), "utf8")).claims.length, 0); assert.ok(existsSync(result.logPath)); };
      const passed = await run(); settled(passed, "passed"); assert.match(readFileSync(passed.logPath, "utf8"), /ok/);
      const originalRecord = readFileSync(passed.recordPath, "utf8"); writeFileSync(passed.recordPath, "{partial"); assert.throws(() => readHostCheckRecord(passed.recordPath));
      for (const alteration of [{ logPath: join(f.dir, "unrelated.log") }, { attempt: "f".repeat(32) }, { workspace: "other" }, { branch: `pi-workspace/${"f".repeat(32)}` }, { exitCode: null }, { commandPid: null }, { spawnError: "ENOENT" }, { startupError: "startup failed", evidence: "incomplete" }, { logError: "log failed", evidence: "incomplete" }, { outcome: "failed", execution: "exited", pid: null, commandPid: null, exitCode: null, signal: null, cleanup: "not-needed" }, { outcome: "timed-out", execution: "not-started", pid: null, commandPid: null, exitCode: null, signal: null, cleanup: "not-needed" }, { outcome: "failed", execution: "spawn-failed", pid: 100, commandPid: 101, exitCode: null, signal: null, spawnError: "ENOENT" }, { outcome: "cancelled", execution: "exited", pid: null, commandPid: null, exitCode: null, signal: null, cleanup: "not-needed" }]) { const forged = { ...JSON.parse(originalRecord), ...alteration }; writeFileSync(passed.recordPath, JSON.stringify(forged)); assert.throws(() => readHostCheckRecord(passed.recordPath)); }
      writeFileSync(passed.recordPath, originalRecord);
      config([process.execPath, "-e", "process.stdout.write('x'.repeat(1200000))"]); const large = await run(); assert.equal(large.outcome, "passed"); assert.equal(large.truncated, true); assert.equal(statSync(large.logPath).size, 1048576);
      assert.equal(readFileSync(join(repo, "file"), "utf8"), "source");
      config([process.execPath, "-e", "process.exit(7)"]); const failed = await run(); settled(failed, "failed"); assert.equal(failed.exitCode, 7);
      const failedRecord = readFileSync(failed.recordPath, "utf8"); for (const alteration of [{ spawnError: "EIO" }, { startupError: "startup failed", evidence: "incomplete" }, { logError: "log failed", evidence: "incomplete" }]) { writeFileSync(failed.recordPath, JSON.stringify({ ...JSON.parse(failedRecord), ...alteration })); assert.throws(() => readHostCheckRecord(failed.recordPath)); } writeFileSync(failed.recordPath, failedRecord);
      config(["/not-an-executable-b3"]); const missing = await run(); settled(missing, "failed"); assert.equal(missing.spawnError, "ENOENT");
      const missingRecord = readFileSync(missing.recordPath, "utf8"); for (const alteration of [{ spawnError: undefined }, { startupError: "startup failed", evidence: "incomplete" }, { logError: "log failed", evidence: "incomplete" }]) { writeFileSync(missing.recordPath, JSON.stringify({ ...JSON.parse(missingRecord), ...alteration })); assert.throws(() => readHostCheckRecord(missing.recordPath)); } writeFileSync(missing.recordPath, missingRecord);
      config([process.execPath, "-e", "setInterval(()=>{},1000)"], ".", 200); settled(await run(), "timed-out");
      const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 100); try { settled(await run({ signal: controller.signal }), "cancelled"); } finally { clearTimeout(timer); }
      config([process.execPath, "-e", "setInterval(()=>{},1000)"], ".", 500);
      const inFlight = run();
      const lifecycleModule = new URL("../pi-extension/subagents/workspace-lifecycle.ts", import.meta.url).href;
      const probe = `import {acquireNamedWorkspace} from ${JSON.stringify(lifecycleModule)}; try { acquireNamedWorkspace(JSON.parse(process.argv[1])); process.exitCode=9; } catch(e) { if (!/conflicting or uncertain owners/.test(e.message)) process.exitCode=8; }`;
      execFileSync(process.execPath, ["--input-type=module", "-e", probe, JSON.stringify({ cwd: repo, name: "feature", access: "write", attempt: "c".repeat(32), session: join(first.workspace!.source, ".external") })], { timeout: 15000, stdio: "pipe" });
      assert.equal((await inFlight).outcome, "timed-out");
      writeFileSync(join(repo, ".pi", "subagent-checks.json"), "{bad"); await assert.rejects(run());
      config([process.execPath, "-e", "process.exit(0)"], "../outside"); await assert.rejects(run(), /Invalid host check definition/);
      symlinkSync(repo, join(first.workspace!.path, "escape")); config([process.execPath, "-e", "process.exit(0)"], "escape"); await assert.rejects(run(), /escapes|symlink/);
      config([process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'oversize')`, ...Array(16).fill("x".repeat(4050))]);
      await assert.rejects(run(), /record would exceed/); assert.equal(existsSync(marker), false); assert.equal(JSON.parse(readFileSync(join(claimDir, "state.json"), "utf8")).claims.length, 0);
      config([process.execPath, "-e", "process.exit(0)"]);
      const hostModule = new URL("../pi-extension/subagents/host-checks.ts", import.meta.url).href;
      const mkdirFault = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const orig=fs.mkdirSync;fs.mkdirSync=function(p,...a){if(/\\/check-[a-f0-9]{32}$/.test(String(p))){const e=new Error('fixture');e.code='EIO';throw e}return orig.call(this,p,...a)};syncBuiltinESMExports();const {runHostCheck}=await import(${JSON.stringify(hostModule)});try{await runHostCheck({ctx:{cwd:process.argv[1],isProjectTrusted:()=>true},workspace:'feature',check:'unit'});process.exitCode=9}catch(e){console.log(e.message)}`;
      assert.match(execFileSync(process.execPath, ["--input-type=module", "-e", mkdirFault, repo], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }), /ownership released/);
      assert.equal(JSON.parse(readFileSync(join(claimDir, "state.json"), "utf8")).claims.length, 0);
      for (const kind of ["open", "publish", "spawn"]) {
        const faultCode = `import fs from 'node:fs';import cp from 'node:child_process';import {EventEmitter} from 'node:events';import {syncBuiltinESMExports} from 'node:module';const kind=process.argv[2],open=fs.openSync,rename=fs.renameSync;if(kind==='open')fs.openSync=function(p,...a){if(String(p).endsWith('/output.log')){const e=new Error('fixture');e.code='EIO';throw e}return open.call(this,p,...a)};if(kind==='publish')fs.renameSync=function(a,b){if(String(b).endsWith('/record.json')){const e=new Error('fixture');e.code='EIO';throw e}return rename.call(this,a,b)};if(kind==='spawn')cp.spawn=function(){const c=new EventEmitter();process.nextTick(()=>{const e=new Error('fixture');e.code='ENOENT';c.emit('error',e)});return c};syncBuiltinESMExports();const {runHostCheck}=await import(${JSON.stringify(hostModule)});try{const r=await runHostCheck({ctx:{cwd:process.argv[1],isProjectTrusted:()=>true},workspace:'feature',check:'unit'});console.log(JSON.stringify(r))}catch(e){console.log(e.message)}`;
        const output = execFileSync(process.execPath, ["--input-type=module", "-e", faultCode, repo, kind], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
        if (kind === "spawn") { const result = JSON.parse(output); assert.equal(result.outcome, "failed"); assert.equal(result.pid, null); assert.equal(readHostCheckRecord(result.recordPath).cleanup, "not-needed"); }
        else assert.match(output, /ownership released/);
        assert.equal(JSON.parse(readFileSync(join(claimDir, "state.json"), "utf8")).claims.length, 0);
      }
      const preCancel = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const c=new AbortController(),rename=fs.renameSync;fs.renameSync=function(a,b){const r=rename.call(this,a,b);if(String(b).endsWith('/record.json'))c.abort();return r};syncBuiltinESMExports();const {runHostCheck}=await import(${JSON.stringify(hostModule)});console.log(JSON.stringify(await runHostCheck({ctx:{cwd:process.argv[1],isProjectTrusted:()=>true},workspace:'feature',check:'unit',signal:c.signal})))`;
      const preResult = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", preCancel, repo], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] })); assert.equal(preResult.outcome, "cancelled"); assert.equal(preResult.pid, null); assert.equal(readHostCheckRecord(preResult.recordPath).cleanup, "not-needed"); assert.equal(JSON.parse(readFileSync(join(claimDir, "state.json"), "utf8")).claims.length, 0);
      config([process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'unexpected')`]);
      const startupFault = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const rename=fs.renameSync;let n=0;fs.renameSync=function(a,b){if(String(b).endsWith('/record.json')&&++n===2){const e=new Error('fixture');e.code='EIO';throw e}return rename.call(this,a,b)};syncBuiltinESMExports();const {runHostCheck}=await import(${JSON.stringify(hostModule)});console.log(JSON.stringify(await runHostCheck({ctx:{cwd:process.argv[1],isProjectTrusted:()=>true},workspace:'startup',check:'unit'})))`;
      const startup = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", startupFault, repo], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }));
      assert.equal(startup.outcome, "failed"); assert.equal(startup.execution, "not-started"); assert.equal(startup.cleanup, "settled"); assert.equal(startup.evidence, "incomplete"); assert.match(startup.startupError, /publication.*EIO/); assert.equal(readHostCheckRecord(startup.recordPath).startupError, startup.startupError); assert.equal(existsSync(marker), false); assert.equal(JSON.parse(readFileSync(join(startupWorkspace.workspaceClaim!.directory, "state.json"), "utf8")).claims.length, 0);
      const readinessFault = `import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';const spawn=cp.spawn;cp.spawn=function(...a){const p=spawn.apply(this,a),on=p.on;p.on=function(event,fn){return on.call(this,event,event==='message'?(m,...rest)=>{if(m?.type!=='ready')fn(m,...rest)}:fn)};return p};syncBuiltinESMExports();const {runHostCheck}=await import(${JSON.stringify(hostModule)});console.log(JSON.stringify(await runHostCheck({ctx:{cwd:process.argv[1],isProjectTrusted:()=>true},workspace:'readiness',check:'unit'})))`;
      const readiness = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", readinessFault, repo], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] })); assert.equal(readiness.outcome, "failed"); assert.equal(readiness.execution, "not-started"); assert.equal(readiness.cleanup, "settled"); assert.equal(readiness.evidence, "incomplete"); assert.match(readiness.startupError, /readiness.*deadline/); assert.equal(readHostCheckRecord(readiness.recordPath).startupError, readiness.startupError); assert.equal(existsSync(marker), false); assert.equal(JSON.parse(readFileSync(join(readinessWorkspace.workspaceClaim!.directory, "state.json"), "utf8")).claims.length, 0);
      config([process.execPath, "-e", "console.log('log failure')"]);
      const logFault = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const open=fs.openSync,write=fs.writeSync;let fd;fs.openSync=function(p,...a){const v=open.call(this,p,...a);if(String(p).endsWith('/output.log'))fd=v;return v};fs.writeSync=function(f,...a){if(f===fd){const e=new Error('fixture');e.code='ENOSPC';throw e}return write.call(this,f,...a)};syncBuiltinESMExports();const {runHostCheck}=await import(${JSON.stringify(hostModule)});console.log(JSON.stringify(await runHostCheck({ctx:{cwd:process.argv[1],isProjectTrusted:()=>true},workspace:'logfailure',check:'unit'})))`;
      const logResult = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", logFault, repo], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }));
      assert.equal(logResult.outcome, "uncertain"); assert.equal(logResult.evidence, "incomplete"); assert.equal(logResult.cleanup, "settled"); assert.match(logResult.logError, /ENOSPC/); assert.equal(readHostCheckRecord(logResult.recordPath).evidence, "incomplete"); assert.equal(JSON.parse(readFileSync(join(logWorkspace.workspaceClaim!.directory, "state.json"), "utf8")).claims.length, 0);
      config([process.execPath, "-e", "process.exit(0)"]);
      const held = acquireNamedWorkspace({ cwd: repo, name: "feature", access: "review", attempt: "b".repeat(32), session: join(first.workspace!.source, ".held") });
      try { await assert.rejects(run(), /conflicting or uncertain owners/); } finally { releaseWorkspaceClaim(held.claim); }
      config([process.execPath, "-e", "const p=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(p.pid);setInterval(()=>{},1000)"], ".", 500);
      const descendant = await run(); assert.ok(["timed-out", "uncertain"].includes(descendant.outcome));
      const pid = Number(readFileSync(descendant.logPath, "utf8").trim()); assert.ok(Number.isInteger(pid) && pid > 0);
      if (descendant.outcome === "uncertain") { assert.equal(readHostCheckRecord(descendant.recordPath).outcome, "uncertain"); await assert.rejects(run(), /conflicting or uncertain owners/); }
      else { settled(descendant, "timed-out"); assert.throws(() => process.kill(pid, 0), (e: any) => e.code === "ESRCH"); }
      {
        // Isolated fault injection: fail only the final atomic record publication.
        // The child has settled by then, but durable evidence remains incomplete and fenced.
        config([process.execPath, "-e", "console.log('publication fixture')"]);
        const fault = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'; const orig=fs.renameSync; let n=0; fs.renameSync=function(a,b){if(String(b).endsWith('/record.json') && ++n===3){const e=new Error('fixture final rename');e.code='EIO';throw e;}return orig.call(this,a,b)};syncBuiltinESMExports();const {runHostCheck}=await import(${JSON.stringify(hostModule)});try{await runHostCheck({ctx:{cwd:process.argv[1],isProjectTrusted:()=>true},workspace:'publication',check:'unit'});process.exitCode=9}catch(e){console.log(e.message)}`;
        const text = execFileSync(process.execPath, ["--input-type=module", "-e", fault, repo], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
        assert.match(text, /ownership retained/); const pubDir = publicationWorkspace.workspaceClaim!.directory; const state = JSON.parse(readFileSync(join(pubDir, "state.json"), "utf8")); assert.equal(state.claims.length, 1);
        const dir = join(pubDir, `check-${state.claims[0].attempt}`); const partial = readHostCheckRecord(join(dir, "record.json")); assert.equal(partial.outcome, "running"); assert.ok(partial.pid > 0); assert.match(readFileSync(partial.logPath, "utf8"), /publication fixture/);
        await assert.rejects(run({ workspace: "publication" }), /conflicting or uncertain owners/);
      }
    } finally {
      // Preserve unknown claims or failed ownership inspection, never delete uncertain work.
      if (claimDir) { try { const dirs = readdirSync(join(claimDir, "..")); if (dirs.every(name => JSON.parse(readFileSync(join(claimDir!, "..", name, "state.json"), "utf8")).claims.length === 0)) f.cleanup(); else console.error(`B3 fixture retained: ${f.dir}`); } catch { console.error(`B3 fixture retained: ${f.dir}`); } }
      else console.error(`B3 fixture retained: ${f.dir}`);
    }
  });

  it("continues a named workspace through resume, reuse and quiescent review", async () => {
    const { releaseWorkspaceClaim } = await import("../pi-extension/subagents/workspace-lifecycle.ts");
    const f = fixture({ tools: "read", autoExit: true, sessionMode: "lineage-only" }, "rex");
    const repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    const signal = new AbortController().signal;
    const watch = (running: any, current = true, evidence = "exit-probe") => watchSubagent(running, signal, {
      getExitProbe: () => () => 0, getModuleAbortSignal: () => signal,
      pollForExit: async () => ({ exitCode: 0, completionEvidence: evidence } as any),
      observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }), closeSurface() {}, isCurrent: () => current, remove() {}, release() {},
    });
    const crossProcess = (access: string) => {
      const module = new URL("../pi-extension/subagents/workspace-lifecycle.ts", import.meta.url).href;
      const code = `import { acquireNamedWorkspace } from ${JSON.stringify(module)}; try { console.log(JSON.stringify(acquireNamedWorkspace(JSON.parse(process.argv[1])).claim)); } catch (e) { console.error(e.message); process.exitCode=7; }`;
      return execFileSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify({ cwd: repo, name: "feature", access, attempt: "a".repeat(32), session: join(f.sessions, "external.jsonl") })], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
    };
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "source"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir });
      f.deps.registerWorkspace = () => {};
      const first = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "feature" } }, f.ctx, undefined, f.deps);
      writeFileSync(join(first.workspace!.path, "file"), "retained edit");
      assert.throws(() => crossProcess("write"), /conflicting or uncertain owners/);
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "new", name: "feature" } }, f.ctx, undefined, f.deps), /already exists/);
      await watch(first);
      const saved = readSubagentLoadout(first.sessionFile, true)!;
      const beforeResume = f.events.filter(x => x === "spawn").length;
      await assert.rejects(resume({ name: first.name, message: "continue", sessionFile: first.sessionFile, loadout: { ...saved, toolAllowlist: "read,bash,ask_question" }, id: "altered", startTime: Date.now() }, f.ctx, f.deps), /loadout mismatch/);
      assert.equal(f.events.filter(x => x === "spawn").length, beforeResume);
      f.deps.configuration.loadAgentDefaults = () => { throw new Error("resume consulted changed profile"); };
      const resumed = await resume({ name: first.name, message: "continue", sessionFile: first.sessionFile, loadout: saved, id: "resume-original", startTime: Date.now() }, f.ctx, f.deps);
      assert.equal(resumed.running.workspace?.path, first.workspace!.path);
      assert.match(f.command(), /--tools/); assert.match(f.command(), /read,ask_question/);
      assert.equal(readFileSync(join(first.workspace!.path, "file"), "utf8"), "retained edit");
      await watch(resumed.running);
      f.deps.configuration.loadAgentDefaults = () => ({ tools: "read", autoExit: true, sessionMode: "lineage-only" });
      const next = await launchSubagent({ ...f.params, name: "next", workspace: { mode: "reuse", name: "feature" } }, f.ctx, undefined, f.deps);
      assert.equal(next.workspace?.path, first.workspace!.path); assert.equal(readFileSync(join(next.workspace!.path, "file"), "utf8"), "retained edit");
      assert.throws(() => releaseWorkspaceClaim(first.workspaceClaim!), /owner mismatch/);
      assert.throws(() => crossProcess("review"), /conflicting or uncertain owners/);
      await watch(next);
      f.deps.configuration.loadAgentDefaults = () => ({ tools: "read,bash" });
      const beforeUnsafeReview = f.events.filter(x => x === "spawn").length;
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "feature", access: "review" } }, f.ctx, undefined, f.deps), /review requires/);
      assert.equal(f.events.filter(x => x === "spawn").length, beforeUnsafeReview);
      f.deps.configuration.loadAgentDefaults = () => ({ tools: "read", autoExit: true, sessionMode: "lineage-only" });
      const external = JSON.parse(crossProcess("review"));
      const review = await launchSubagent({ ...f.params, name: "review", workspace: { mode: "reuse", name: "feature", access: "review" } }, f.ctx, undefined, f.deps);
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "feature" } }, f.ctx, undefined, f.deps), /conflicting or uncertain owners/);
      await watch(review); releaseWorkspaceClaim(external);
      const reviewLoadout = readSubagentLoadout(review.sessionFile, true)!, extension = join(f.root, "question-extension.ts");
      writeFileSync(extension, "export default {};\n");
      f.deps.configuration.getToolExtensionPath = tool => tool === "ask_question" ? extension : undefined;
      const beforeChangedReview = f.events.filter(x => x === "spawn").length;
      await assert.rejects(resume({ name: review.name, message: "continue", sessionFile: review.sessionFile, loadout: reviewLoadout, id: "review-unsafe", startTime: Date.now() }, f.ctx, f.deps), /loadout mismatch|review.*extension/i);
      assert.equal(f.events.filter(x => x === "spawn").length, beforeChangedReview);
      f.deps.configuration.getToolExtensionPath = tool => tool === "custom" ? join(f.root, "custom.ts") : undefined;
      const identity = join(first.workspaceClaim!.directory, "identity.json"), original = readFileSync(identity, "utf8");
      writeFileSync(identity, "{broken");
      const before = f.events.filter(x => x === "spawn").length;
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "feature" } }, f.ctx, undefined, f.deps));
      assert.equal(f.events.filter(x => x === "spawn").length, before); writeFileSync(identity, original);
      const binding = `${first.workspace!.recordPath}.binding`, bindingBytes = readFileSync(binding, "utf8"); unlinkSync(binding);
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "feature" } }, f.ctx, undefined, f.deps));
      assert.equal(f.events.filter(x => x === "spawn").length, before); writeFileSync(binding, bindingBytes, { mode: 0o600 });
      assert.equal(readFileSync(join(repo, "file"), "utf8"), "source");
    } finally { f.cleanup(); }
  });

  it("composes workspace ownership with delegation budgets and resume grants", async () => {
    const f = fixture({ tools: "read", autoExit: true, sessionMode: "lineage-only" }, "rex"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    const signal = new AbortController().signal;
    const watch = (running: any) => watchSubagent(running, signal, { getExitProbe: () => () => 0, getModuleAbortSignal: () => signal, pollForExit: async () => ({ exitCode: 0, completionEvidence: "exit-probe" }), observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }), closeSurface() {}, remove() {}, release() {} });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid"); writeFileSync(join(repo, "file"), "source"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      mkdirSync(join(f.dir, ".pi")); writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }));
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir }); f.deps.registerWorkspace = () => {};
      const first = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "budget" } }, f.ctx, undefined, f.deps);
      assert.ok(first.delegationReservation); assert.match(f.command(), /PI_SUBAGENT_TREE_GRANT=/);
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "budget" } }, f.ctx, undefined, f.deps), /active/i);
      await watch(first);
      const loadout = readSubagentLoadout(first.sessionFile, true)!;
      const resumed = await resume({ name: first.name, message: "continue", sessionFile: first.sessionFile, loadout, id: "budget-resume", startTime: Date.now() }, f.ctx, f.deps);
      assert.ok(resumed.running.delegationReservation); assert.match(f.command(), /PI_SUBAGENT_TREE_GRANT=/);
      await watch(resumed.running);
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "budget" } }, f.ctx, undefined, f.deps), /total/i);
    } finally { f.cleanup(); }
  });

  it("retains workspace ownership on cancellation, backend uncertainty and stale callbacks", async () => {
    const f = fixture({ tools: "read", autoExit: true }, "rex"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid"); writeFileSync(join(repo, "file"), "source"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir }); f.deps.registerWorkspace = () => {};
      const first = await launchSubagent({ ...f.params, workspace: { mode: "new", name: "uncertain" } }, f.ctx, undefined, f.deps);
      const ctrl = new AbortController(); ctrl.abort();
      await watchSubagent(first, ctrl.signal, { getExitProbe: () => () => 0, getModuleAbortSignal: () => ctrl.signal, pollForExit: async () => ({ exitCode: 0, completionEvidence: "exit-probe" }), observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }), closeSurface() {}, isCurrent: () => false, remove() {}, release() {} });
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "uncertain" } }, f.ctx, undefined, f.deps), /conflicting or uncertain/);
      f.deps.backend.spawnSurfaceOnePhase = () => { throw new Error("uncertain backend mutation"); };
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "new", name: "backend" } }, f.ctx, undefined, f.deps), (error: any) => /retained/.test(error.message) && /uncertain backend mutation/.test(error.cause?.message));
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "reuse", name: "backend" } }, f.ctx, undefined, f.deps), /conflicting or uncertain/);
    } finally { f.cleanup(); }
  });

  it("launches a managed workspace only after session binding and restricted loadout are durable", async () => {
    const { validateWorkspaceSession } = await import("../pi-extension/subagents/workspaces.ts");
    const f = fixture({ tools: "read", autoExit: true, sessionMode: "lineage-only" }, "rex");
    const repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "original"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir });
      let workspace: any, session = "";
      f.deps.registerWorkspace = (s, w) => { session = s; workspace = w; };
      const spawn = f.deps.backend.spawnSurfaceOnePhase;
      f.deps.backend.spawnSurfaceOnePhase = (...args) => {
        assert.ok(workspace); validateWorkspaceSession({ version: 1, workspace, childSession: session });
        const loadout = readSubagentLoadout(session, true)!;
        assert.equal(loadout.cwd, workspace.path); assert.equal(loadout.toolAllowlist, "read,ask_question");
        assert.equal(JSON.parse(readFileSync(session, "utf8").split("\n")[0]).cwd, workspace.path);
        assert.deepEqual(loadout.workspace, workspace);
        return spawn(...args);
      };
      const child = await launchSubagent({ ...f.params, workspace: { mode: "new" } }, f.ctx, undefined, f.deps);
      assert.equal(child.workspace?.path, workspace.path);
      assert.match(f.command(), /--tools/);
      assert.ok(f.command().startsWith(`cd ${shellEscape(workspace.path)} && `));
      const runtime = createLiveSubagentRuntime({ send() {}, backendLabel: () => "tmux" });
      runtime.register(child);
      assert.deepEqual((runtime.inspect("parent") as any).records[0].workspace, { path: workspace.path, branch: workspace.branch, integrated: false, name: child.workspaceClaim!.name, access: "write" });
      const { publishAttemptResult } = await import("../pi-extension/subagents/results.ts");
      let completion: any;
      const publication = publishAttemptResult(child, { name: child.name, task: child.task, exitCode: 0, output: "done", outputKind: "assistant" }, { resumed: false }, event => { completion = event; });
      const { readAttemptResult } = await import("../pi-extension/subagents/results.ts");
      const durable = readAttemptResult(publication.resultRef, child);
      assert.equal(durable.version, 4);
      assert.deepEqual(durable.workspace, { version: 2, identity: workspace, name: child.workspaceClaim!.name, access: "write", integrated: false });
      const legacy = { ...child, id: "legacy-v3", workspaceClaim: undefined };
      const legacyPublication = publishAttemptResult(legacy, { name: legacy.name, task: legacy.task, exitCode: 0, output: "done", outputKind: "assistant" }, { resumed: false }, () => {});
      const legacyReadback = readAttemptResult(legacyPublication.resultRef, legacy);
      assert.equal(legacyReadback.version, 3); assert.deepEqual(legacyReadback.workspace, { version: 1, identity: workspace, integrated: false });
      assert.throws(() => readAttemptResult(publication.resultRef, { ...child, workspace: { ...workspace, branch: "wrong" } }), /identity|workspace/i);
      assert.deepEqual(completion.details.workspace, { path: workspace.path, branch: workspace.branch, integrated: false, name: child.workspaceClaim!.name, access: "write" });
      assert.ok(completion.content.includes(workspace.path)); assert.match(completion.content, /not integrated/);
      assert.match(completion.content, /does not establish independent review, check results or freshness/); assert.match(completion.content, /subagent_check_status/);
      const steps = ["completed retained edit", "scoped read-only Git status and diff", "start read-only review", "matching review automatic completion", "inspect the OLD historical check", "run the current configured check", "inspect the NEW check attempt"];
      let position = -1; for (const step of steps) { const at = completion.content.indexOf(step); assert.ok(at > position, `handoff missing or out of order: ${step}`); position = at; }
      assert.match(completion.content, /do not batch.*freshness.*review/i);
      const loadout = readSubagentLoadout(session, true)!;
      await assert.rejects(resume({ name: child.name, message: "continue", sessionFile: session, loadout, id: "later", startTime: 1 }, f.ctx, f.deps), /conflicting or uncertain owners/);
      const { registerName } = await import("../pi-extension/subagents/session.ts");
      registerName(join(f.dir, "artifacts", "parent"), child.name, { sessionFile: session, sessionId: null });
      const sidecar = session + ".loadout.json", original = readFileSync(sidecar, "utf8"), stripped = JSON.parse(original); delete stripped.workspace;
      writeFileSync(sidecar, JSON.stringify(stripped));
      const mock = createMockExtensionApi(); subagentsModule.default(mock.api);
      const message = mock.registeredTools.find(tool => tool.name === "subagent_message");
      await assert.rejects(message.execute("resume-managed", { name: child.name, message: "continue" }, undefined, undefined, f.ctx), /managed workspace resume/i);
      await assert.rejects(resume({ name: child.name, message: "continue", sessionFile: session, loadout: stripped, id: "later", startTime: 1 }, f.ctx, f.deps), /managed workspace resume/i);
      const locator = session + ".workspace.json", locatorBytes = readFileSync(locator, "utf8");
      writeFileSync(locator, "{broken");
      await assert.rejects(message.execute("resume-corrupt", { name: child.name, message: "continue" }, undefined, undefined, f.ctx), /managed workspace resume refused/i);
      writeFileSync(locator, locatorBytes);
      writeFileSync(sidecar, original);
      assert.equal(readFileSync(join(repo, "file"), "utf8"), "original");
    } finally { f.cleanup(); }
  });

  it("retains structured verification together with durable workspace identity", async () => {
    const { captureStructuredResultSnapshot, createStructuredResultProof, publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture({ tools: "read" }, "tmux"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "original"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir });
      f.deps.registerWorkspace = () => {};
      const child = await launchSubagent({ ...f.params, workspace: { mode: "new" }, outputSchema: "true" }, f.ctx, undefined, f.deps);
      writeFileSync(child.sessionFile, JSON.stringify({ type: "session", id: "child", cwd: child.workspace!.path }) + "\n" + JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "{}" }] } }) + "\n");
      const snapshot = captureStructuredResultSnapshot(child, 0);
      const proof = await createStructuredResultProof(snapshot, { validate: async () => ({ status: "valid" }) } as any);
      const result = publishAttemptResult(child, { name: child.name, task: child.task, exitCode: 0, output: "{}", outputKind: "assistant" }, { resumed: false, structured: proof }, () => {});
      const durable = readAttemptResult(result.resultRef, child);
      assert.equal(durable.version, 4); assert.notEqual(durable.verification, "unavailable");
      assert.deepEqual(durable.workspace, { version: 2, identity: child.workspace, name: child.workspaceClaim!.name, access: "write", integrated: false });
      const raw = JSON.parse(readFileSync(result.resultRef, "utf8")); raw.workspace.identity.branch = "tampered"; writeFileSync(result.resultRef, JSON.stringify(raw));
      assert.throws(() => readAttemptResult(result.resultRef, child), /identity|workspace/i);
    } finally { f.cleanup(); }
  });

  it("does not add an invocability restriction to managed launch", async () => {
    const f = fixture({ tools: "read", disableModelInvocation: true });
    try {
      f.deps.registerWorkspace = () => {};
      f.ctx.sessionManager.getSessionFile = () => null;
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "new" } }, f.ctx, undefined, f.deps), /No session file/);
      assert.equal(f.events.includes("create"), false);
    } finally { f.cleanup(); }
  });

  it("rejects unrestricted managed profiles without creating a surface", async () => {
    for (const defs of [{}, { tools: "read,subagent" }, { tools: "read", subagentAgents: ["worker"] }]) {
      const f = fixture(defs, "tmux");
      try {
        f.deps.registerWorkspace = () => {};
        await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "new" } }, f.ctx, undefined, f.deps), /unrestricted|nested/i);
        assert.equal(f.events.includes("create"), false);
      } finally { f.cleanup(); }
    }
  });

  it("does not create a managed surface if sandbox preparation fails, including structured output", async () => {
    for (const outputSchema of [undefined, "true"]) {
      const f = fixture({ tools: "custom" }, "tmux"), repo = join(f.dir, "repo"); mkdirSync(repo);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
      try {
        git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
        writeFileSync(join(repo, "file"), "original"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
        f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir });
        f.deps.registerWorkspace = () => {};
        f.deps.configuration.getToolExtensionPath = () => { throw new Error("injected sandbox failure"); };
        await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "new" }, outputSchema }, f.ctx, undefined, f.deps), (error: any) => /retained/.test(error.message) && /injected sandbox failure/.test(error.cause?.message));
        assert.equal(f.events.includes("create"), false); assert.equal(f.events.includes("send"), false);
      } finally { f.cleanup(); }
    }
  });

  it("retains a managed allocation and creates no surface when required registration fails", async () => {
    const f = fixture({ tools: "read" }, "tmux"), repo = join(f.dir, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 15000, stdio: "pipe" });
    try {
      git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "file"), "original"); git("add", "file"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
      f.deps.configuration.resolveSubagentPaths = () => ({ effectiveCwd: repo, localAgentDir: f.agentDir, effectiveAgentDir: f.agentDir });
      let record = "";
      f.deps.registerWorkspace = (_session, workspace) => { record = workspace.recordPath; throw new Error("registration failure"); };
      await assert.rejects(launchSubagent({ ...f.params, workspace: { mode: "new" } }, f.ctx, undefined, f.deps), (error: any) => /retained/.test(error.message) && /registration failure/.test(error.cause?.message));
      assert.ok(existsSync(record));
      assert.equal(f.events.includes("create"), false); assert.equal(f.events.includes("send"), false);
    } finally { f.cleanup(); }
  });

  it("rejects malformed structured schemas and external runners before backend mutation", async () => {
    for (const [defs, outputSchema, expected] of [
      [{}, "{", /schema preparation invalid: schema-json/],
      [{ cli: "claude" }, "{}", /native Pi runner/],
      [{ cli: "unknown-runner" }, "{}", /native Pi runner/],
      [{}, { type: "object" }, /schema must be JSON text/],
      [{}, '{"type":"not-a-type"}', /schema preparation invalid/],
    ] as const) {
      const f = fixture(defs, "tmux");
      try {
        await assert.rejects(launchSubagent({ ...f.params, outputSchema } as any, f.ctx, undefined, f.deps), expected);
        assert.equal(f.events.some(event => ["backend", "create", "wait", "send", "spawn", "register"].includes(event)), false);
      } finally { f.cleanup(); }
    }
  });

  it("binds structured launch and resume to the retained schema before dispatch", async () => {
    const { readStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const f = fixture({ tools: "read", autoExit: true }, "rex");
    try {
      const markers: any[] = [];
      (f.deps as any).registerStructured = (session: string, marker: unknown) => { markers.push({ session, marker }); };
      const running = await launchSubagent({ ...f.params, outputSchema: '{"type":"object"}' }, f.ctx, undefined, f.deps);
      assert.ok(running.structuredOutput);
      assert.deepEqual(markers, [{ session: running.sessionFile, marker: running.structuredOutput }]);
      const loadout = readSubagentLoadout(running.sessionFile)!;
      assert.deepEqual(loadout.structuredOutput, running.structuredOutput);
      assert.equal(readStructuredContract(running.sessionFile, loadout.structuredOutput)?.schema, '{"type":"object"}');
      const taskFile = join(f.artifacts, "context", readdirSync(join(f.artifacts, "context"))[0]);
      assert.match(readFileSync(taskFile, "utf8"), /JSON.*schema/is);
      assert.equal(statSync(taskFile).mode & 0o777, 0o600);
      writeFileSync(running.sessionFile, '{"type":"session","id":"child"}\n');
      const resumeRequest = { name: f.params.name, message: "follow up", sessionFile: running.sessionFile, loadout, expectedStructuredOutput: running.structuredOutput, id: "resumed", startTime: 1234 };
      const resumed = await resume(resumeRequest, f.ctx, f.deps);
      assert.deepEqual(resumed.running.structuredOutput, running.structuredOutput);
      assert.equal(resumed.running.entryCountBefore, 1);
      const messageDir = join(f.artifacts, "subagent-resume");
      assert.match(readFileSync(join(messageDir, readdirSync(messageDir)[0]), "utf8"), /JSON.*schema/is);
    } finally { f.cleanup(); }
  });

  it("creates distinct initial structured guidance and rejects symlinked directories before dispatch", async () => {
    const f = fixture({}, "tmux");
    try {
      (f.deps as any).registerStructured = () => {};
      await launchSubagent({ ...f.params, outputSchema: "true" }, f.ctx, undefined, f.deps);
      await launchSubagent({ ...f.params, outputSchema: "true" }, f.ctx, undefined, f.deps);
      const directory = join(f.artifacts, "context"), files = readdirSync(directory);
      assert.equal(files.length, 2); assert.notEqual(files[0], files[1]);
      for (const file of files) assert.equal(statSync(join(directory, file)).mode & 0o777, 0o600);
      rmSync(directory, { recursive: true }); symlinkSync(f.dir, directory);
      const dispatched = f.events.filter(e => e === "create" || e === "send").length;
      await assert.rejects(launchSubagent({ ...f.params, outputSchema: "true" }, f.ctx, undefined, f.deps), /ELOOP|ENOTDIR|symlink/i);
      assert.equal(f.events.filter(e => e === "create" || e === "send").length, dispatched);
    } finally { f.cleanup(); }
  });

  it("does not inherit a parent's structured contract into a nested child", async () => {
    const f = fixture({}, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      (f.deps as any).registerStructured = () => {};
      const parent = await launchSubagent({ ...f.params, outputSchema: "true" }, f.ctx, undefined, f.deps);
      writeFileSync(parent.sessionFile, '{"type":"session","id":"parent-child"}\n');
      process.env.PI_SUBAGENT = "1";
      const ctx = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager, getSessionFile: () => parent.sessionFile } };
      const nested = await launchSubagent({ ...f.params, name: "nested" }, ctx, undefined, f.deps);
      assert.equal(nested.structuredOutput, undefined);
      assert.equal(readSubagentLoadout(nested.sessionFile)?.structuredOutput, undefined);
      assert.equal(existsSync(nested.sessionFile + ".structured-output.json"), false);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("refuses structured dispatch when required registry publication fails", async () => {
    const f = fixture({}, "tmux");
    try {
      (f.deps as any).registerStructured = () => { throw new Error("registry failure"); };
      await assert.rejects(launchSubagent({ ...f.params, outputSchema: "true" }, f.ctx, undefined, f.deps), /registry failure/);
      assert.equal(f.events.some(e => ["create", "wait", "send", "spawn", "register"].includes(e)), false);
    } finally { f.cleanup(); }
  });

  it("writes distinct private structured resume guidance and rejects a symlinked guidance directory", async () => {
    const f = fixture({}, "rex");
    try {
      (f.deps as any).registerStructured = () => {};
      const child = await launchSubagent({ ...f.params, outputSchema: "true" }, f.ctx, undefined, f.deps);
      writeFileSync(child.sessionFile, '{"type":"session","id":"child"}\n');
      const loadout = readSubagentLoadout(child.sessionFile)!;
      const req = { name: f.params.name, message: "follow up", sessionFile: child.sessionFile, loadout, expectedStructuredOutput: child.structuredOutput, id: "resume", startTime: 1 };
      await resume(req, f.ctx, f.deps); await resume({ ...req, id: "resume2" }, f.ctx, f.deps);
      const directory = join(f.artifacts, "subagent-resume"), files = readdirSync(directory);
      assert.equal(files.length, 2); assert.notEqual(files[0], files[1]);
      for (const file of files) assert.equal(statSync(join(directory, file)).mode & 0o777, 0o600);
      rmSync(directory, { recursive: true }); symlinkSync(f.dir, directory);
      const before = f.events.filter(e => e === "spawn").length;
      await assert.rejects(resume({ ...req, id: "resume3" }, f.ctx, f.deps), /ELOOP|ENOTDIR|symlink/i);
      assert.equal(f.events.filter(e => e === "spawn").length, before);
    } finally { f.cleanup(); }
  });

  it("rejects an authenticated managed snapshot that differs from prepared structured marker", async () => {
    const { finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const f = fixture({}, "rex"), validator = new StructuredOutputValidator(), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi"));
      writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 3 }));
      const child = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      writeFileSync(child.sessionFile, '{"type":"session","id":"child"}\n'); await finishDelegation(child.delegationReservation!);
      const prepared = await validator.prepare("true"); if (prepared.status !== "valid") throw new Error("prepare failed");
      const marker = persistStructuredContract(child.sessionFile, prepared.descriptor);
      const loadout = { ...readSubagentLoadout(child.sessionFile)!, structuredOutput: marker };
      const state = join(f.parent + ".delegation-tree", "state.json"), grantPath = child.sessionFile + ".delegation-grant.json";
      const before = readFileSync(state, "utf8"), beforeGrant = readFileSync(grantPath, "utf8"), spawns = f.events.filter(e => e === "spawn").length;
      await assert.rejects(resume({ name: f.params.name, message: "follow up", sessionFile: child.sessionFile, loadout, expectedStructuredOutput: marker, id: "resume", startTime: 1 }, f.ctx, f.deps), /Authenticated structured output marker mismatch/);
      assert.equal(readFileSync(state, "utf8"), before); assert.equal(readFileSync(grantPath, "utf8"), beforeGrant);
      assert.equal(f.events.filter(e => e === "spawn").length, spawns);
    } finally {
      await validator.dispose();
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("guards against on-disk authenticated loadout replacement after preparation", async () => {
    const { finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const f = fixture({}, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi"));
      writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 3 }));
      (f.deps as any).registerStructured = () => {};
      const child = await launchSubagent({ ...f.params, outputSchema: "true" }, f.ctx, undefined, f.deps);
      writeFileSync(child.sessionFile, '{"type":"session","id":"child"}\n'); await finishDelegation(child.delegationReservation!);
      const loadoutPath = child.sessionFile + ".loadout.json", statePath = join(f.parent + ".delegation-tree", "state.json"), grantPath = child.sessionFile + ".delegation-grant.json";
      const loadout = readSubagentLoadout(child.sessionFile)!, marker = child.structuredOutput!, grantBefore = readFileSync(grantPath, "utf8");
      let mutatedState = "", mutations = 0;
      const ctx = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager, getSessionFile: () => {
        mutations++;
        const changed = JSON.parse(readFileSync(loadoutPath, "utf8")); delete changed.structuredOutput;
        const raw = JSON.stringify(changed); writeFileSync(loadoutPath, raw);
        const state = JSON.parse(readFileSync(statePath, "utf8"));
        state.attempts.at(-1).loadoutHash = createHash("sha256").update(raw).digest("hex");
        mutatedState = JSON.stringify(state); writeFileSync(statePath, mutatedState);
        return f.parent;
      } } };
      const spawns = f.events.filter(e => e === "spawn").length;
      await assert.rejects(resume({ name: f.params.name, message: "follow up", sessionFile: child.sessionFile, loadout, expectedStructuredOutput: marker, id: "resume", startTime: 1 }, ctx, f.deps), /Authenticated structured output marker mismatch/);
      assert.equal(mutations, 1); assert.equal(readFileSync(statePath, "utf8"), mutatedState);
      assert.equal(readFileSync(grantPath, "utf8"), grantBefore); assert.equal(f.events.filter(e => e === "spawn").length, spawns);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("keeps the managed grant unchanged when structured resume marker mismatches", async () => {
    const { finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const f = fixture({}, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi"));
      writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 3 }));
      (f.deps as any).registerStructured = () => {};
      const child = await launchSubagent({ ...f.params, outputSchema: '{"type":"object"}' }, f.ctx, undefined, f.deps);
      writeFileSync(child.sessionFile, '{"type":"session","id":"child"}\n');
      await finishDelegation(child.delegationReservation!);
      const original = readSubagentLoadout(child.sessionFile)!;
      const statePath = join(f.parent + ".delegation-tree", "state.json"), grantPath = child.sessionFile + ".delegation-grant.json";
      const state = readFileSync(statePath, "utf8"), savedGrant = readFileSync(grantPath, "utf8");
      const wrong = { ...child.structuredOutput!, digest: "0".repeat(64) };
      await assert.rejects(resume({ name: f.params.name, message: "follow up", sessionFile: child.sessionFile, loadout: original, expectedStructuredOutput: wrong, id: "resume", startTime: 1 }, f.ctx, f.deps), /marker/i);
      assert.equal(readFileSync(statePath, "utf8"), state);
      assert.equal(readFileSync(grantPath, "utf8"), savedGrant);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("refuses structured resume with missing or altered retained artifacts before dispatch", async () => {
    const f = fixture({}, "rex");
    try {
      (f.deps as any).registerStructured = () => {};
      const child = await launchSubagent({ ...f.params, outputSchema: '{"type":"object"}' }, f.ctx, undefined, f.deps);
      writeFileSync(child.sessionFile, '{"type":"session","id":"child"}\n');
      const loadout = readSubagentLoadout(child.sessionFile)!;
      const request = { name: f.params.name, message: "follow up", sessionFile: child.sessionFile, loadout, expectedStructuredOutput: child.structuredOutput, id: "resume", startTime: 1 };
      const count = () => f.events.filter(e => ["create", "send", "spawn"].includes(e)).length;
      const before = count();
      await assert.rejects(resume({ ...request, loadout: { ...loadout, structuredOutput: undefined } }, f.ctx, f.deps), /marker/i);
      await assert.rejects(resume({ ...request, expectedStructuredOutput: undefined }, f.ctx, f.deps), /marker/i);
      unlinkSync(child.sessionFile + ".structured-output.json");
      await assert.rejects(resume(request, f.ctx, f.deps), /missing/i);
      assert.equal(count(), before);
    } finally { f.cleanup(); }
  });

  it("allows a safely readable ordinary child loadout to launch a nested subagent", async () => {
    const { writeSubagentLoadout } = await import("../pi-extension/subagents/session.ts");
    const f = fixture({ tools: "read", subagentAgents: ["nested"] }, "rex");
    const oldSubagent = process.env.PI_SUBAGENT, oldGrant = process.env.PI_SUBAGENT_TREE_GRANT, oldAllowed = process.env.PI_SUBAGENT_ALLOWED;
    delete process.env.PI_SUBAGENT_TREE_GRANT; process.env.PI_SUBAGENT = "1"; process.env.PI_SUBAGENT_ALLOWED = "nested";
    try {
      const loadout = { agent: "parent", toolAllowlist: "read", model: null, thinking: null, systemPromptMode: null, identity: null, spawnable: ["nested"], autoExit: true, cwd: f.dir, agentDir: null };
      const mask = process.umask(0o022);
      try { writeSubagentLoadout(f.parent, loadout); } finally { process.umask(mask); }
      assert.equal(statSync(f.parent + ".loadout.json").mode & 0o777, 0o644);
      assert.deepEqual(JSON.parse(readFileSync(f.parent + ".loadout.json", "utf8")).spawnable, ["nested"]);
      const running = await launchSubagent({ ...f.params, agent: "nested" }, f.ctx, undefined, f.deps);
      assert.equal(running.delegationReservation, undefined);
      assert.match(f.command(), /--no-extensions/); assert.match(f.command(), /--tools\s+['"]?read/);
      assert.match(f.command(), /PI_SUBAGENT_ALLOWED=/);
      const state = JSON.parse(readFileSync(join(f.parent + ".delegation-tree", "state.json"), "utf8"));
      assert.equal(state.policy, null); assert.deepEqual(state.attempts, []);
      assert.equal(f.events.filter(e => e === "spawn").length, 1);
    } finally {
      if (oldSubagent === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = oldSubagent;
      if (oldGrant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = oldGrant;
      if (oldAllowed === undefined) delete process.env.PI_SUBAGENT_ALLOWED; else process.env.PI_SUBAGENT_ALLOWED = oldAllowed;
      f.cleanup();
    }
  });

  it("refunds a provably pre-backend launch failure", async () => {
    const f = fixture({}, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi"));
      writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 }));
      writeFileSync(f.artifacts, "not a directory");
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps));
      assert.ok(!f.events.some(e => ["create", "send", "spawn"].includes(e)));
      unlinkSync(f.artifacts);
      const running = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      assert.ok(running.delegationReservation);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("refuses a managed descendant with missing grant before backend mutation", async () => {
    const f = fixture({}, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi")); writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 2, maxTotalLaunches: 2 }));
      const child = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      writeFileSync(child.sessionFile, "{}"); unlinkSync(child.sessionFile + ".delegation-grant.json");
      process.env.PI_SUBAGENT = "1";
      const ctx = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager, getSessionFile: () => child.sessionFile } };
      const before = f.events.filter(e => ["create", "send", "spawn"].includes(e)).length;
      await assert.rejects(launchSubagent(f.params, ctx, undefined, f.deps), /managed|grant/i);
      assert.equal(f.events.filter(e => ["create", "send", "spawn"].includes(e)).length, before);
      assert.equal(existsSync(child.sessionFile + ".delegation-anchor.json"), false);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("refunds pre-dispatch seed, count, bind and sandbox failures", async () => {
    const old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    const originalRead = fs.readFileSync, originalRename = fs.renameSync;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      for (const failure of ["seed", "count", "bind", "sandbox"]) {
        const f = fixture({ tools: "custom", ...((failure === "seed" || failure === "count") ? { sessionMode: "fork" } : {}) }, "rex");
        try {
          mkdirSync(join(f.dir, ".pi")); writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 }));
          const params = f.params;
          const beforeParent = readFileSync(f.parent, "utf8");
          const resolveTool = f.deps.configuration.getToolExtensionPath;
          if (failure === "seed" || failure === "count") {
            fs.readFileSync = ((path: any, ...args: any[]) => {
              if (failure === "seed" && path === f.parent) throw new Error("seed failed");
              if (failure === "count" && typeof path === "string" && path.startsWith(f.sessions + "/") && path.endsWith(".jsonl")) throw new Error("count failed");
              return (originalRead as any)(path, ...args);
            }) as typeof fs.readFileSync; syncBuiltinESMExports();
          }
          if (failure === "bind") {
            fs.renameSync = ((from: any, to: any) => { if (String(to).endsWith(".loadout.json")) throw new Error("bind failed"); return originalRename(from, to); }) as typeof fs.renameSync; syncBuiltinESMExports();
          }
          if (failure === "sandbox") f.deps.configuration.getToolExtensionPath = () => { throw new Error("sandbox failed"); };
          await assert.rejects(launchSubagent(params, f.ctx, undefined, f.deps));
          assert.ok(!f.events.some(e => ["create", "send", "spawn"].includes(e)), failure);
          fs.readFileSync = originalRead; fs.renameSync = originalRename; syncBuiltinESMExports();
          writeFileSync(f.parent, beforeParent); f.deps.configuration.getToolExtensionPath = resolveTool;
          assert.ok((await launchSubagent(params, f.ctx, undefined, f.deps)).delegationReservation, failure);
        } finally { fs.readFileSync = originalRead; fs.renameSync = originalRename; syncBuiltinESMExports(); f.cleanup(); }
      }
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
    }
  });

  it("restores the prior resume grant and admission after pre-backend failure", async () => {
    const f = fixture({ tools: "read", subagentAgents: ["nested"] }, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi"));
      writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }));
      const first = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      const { finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
      await finishDelegation(first.delegationReservation!);
      writeFileSync(first.sessionFile, "{}\n");
      const loadoutRaw = readFileSync(first.sessionFile + ".loadout.json", "utf8"), grantRaw = readFileSync(first.sessionFile + ".delegation-grant.json", "utf8");
      const request = { name: first.name, message: "continue", sessionFile: first.sessionFile, loadout: JSON.parse(loadoutRaw), id: "resume", startTime: Date.now() };
      const backend = f.deps.backend.getMuxBackend;
      f.deps.backend.getMuxBackend = () => { throw new Error("query failed"); };
      await assert.rejects(resume(request, f.ctx, f.deps), /query failed/);
      assert.equal(readFileSync(first.sessionFile + ".loadout.json", "utf8"), loadoutRaw);
      assert.equal(readFileSync(first.sessionFile + ".delegation-grant.json", "utf8"), grantRaw);
      f.deps.backend.getMuxBackend = backend;
      assert.ok((await resume(request, f.ctx, f.deps)).running.delegationReservation);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("retains an inspectable resume when grant restoration fails", async () => {
    const f = fixture({ tools: "read" }, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    const rename = fs.renameSync;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi")); writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }));
      const first = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      const { finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts"); await finishDelegation(first.delegationReservation!);
      writeFileSync(first.sessionFile, "{}\n");
      const oldGrant = readFileSync(first.sessionFile + ".delegation-grant.json", "utf8");
      const loadout = JSON.parse(readFileSync(first.sessionFile + ".loadout.json", "utf8"));
      f.deps.backend.getMuxBackend = () => {
        fs.renameSync = ((from: any, to: any) => { if (String(to).endsWith(".delegation-grant.json")) throw new Error("restore failed"); return rename(from, to); }) as typeof fs.renameSync;
        syncBuiltinESMExports(); throw new Error("resume query failed");
      };
      await assert.rejects(resume({ name: first.name, message: "continue", sessionFile: first.sessionFile, loadout, id: "retry", startTime: Date.now() }, f.ctx, f.deps), (error: any) => {
        assert.match(error.message, /recovery is uncertain/); assert.match(String(error.errors[0]), /resume query failed/); assert.match(String(error.errors[1]), /restore failed/); return true;
      });
      fs.renameSync = rename; syncBuiltinESMExports();
      assert.notEqual(readFileSync(first.sessionFile + ".delegation-grant.json", "utf8"), oldGrant);
      const state = JSON.parse(readFileSync(join(f.parent + ".delegation-tree", "state.json"), "utf8"));
      assert.equal(state.attempts.length, 2); assert.equal(state.attempts[0].active, false); assert.equal(state.attempts[1].active, true);
    } finally {
      fs.renameSync = rename; syncBuiltinESMExports();
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("reports both preparation and uncertain unwind persistence failures", async () => {
    const f = fixture({}, "rex"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    const rename = fs.renameSync;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi")); writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 }));
      f.deps.backend.getMuxBackend = () => {
        fs.renameSync = ((from: any, to: any) => { if (String(to).endsWith("state.json")) throw new Error("unwind rename failed"); return rename(from, to); }) as typeof fs.renameSync;
        syncBuiltinESMExports(); throw new Error("backend query failed");
      };
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), (error: any) => {
        assert.match(error.message, /recovery is uncertain/);
        assert.match(String(error.errors[0]), /backend query failed/);
        assert.match(String(error.errors[1]), /unwind rename failed/);
        return true;
      });
      fs.renameSync = rename; syncBuiltinESMExports();
      const state = JSON.parse(readFileSync(join(f.parent + ".delegation-tree", "state.json"), "utf8"));
      assert.equal(state.attempts.length, 1); assert.equal(state.attempts[0].active, true);
      assert.ok(!f.events.some(e => ["create", "send", "spawn"].includes(e)));
    } finally {
      fs.renameSync = rename; syncBuiltinESMExports();
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("retains the reservation when a two-phase backend mutates then throws", async () => {
    const f = fixture({}, "tmux"), old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi")); writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 }));
      f.deps.backend.createSurface = () => { f.events.push("create"); throw new Error("mutated then failed"); };
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), /mutated then failed/);
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), /active/i);
      assert.equal(f.events.filter(e => e === "create").length, 1);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("enforces configured launch and resume admission before backend calls", async () => {
    const f = fixture({ tools: "read", subagentAgents: ["nested"], autoExit: true }, "rex");
    const oldSubagent = process.env.PI_SUBAGENT, oldGrant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    try {
      mkdirSync(join(f.dir, ".pi"));
      writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 2, maxTotalLaunches: 3 }));
      const running = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      assert.ok(running.delegationReservation); assert.match(f.command(), /PI_SUBAGENT_TREE_GRANT=/);
      const count = f.events.filter(x => x === "spawn").length;
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), /active/i);
      assert.equal(f.events.filter(x => x === "spawn").length, count);
      const { finishDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
      await finishDelegation(running.delegationReservation!);
      writeFileSync(running.sessionFile, JSON.stringify({ type: "session", version: 3, id: "child", cwd: f.dir }) + "\n");
      const loadout = JSON.parse(readFileSync(running.sessionFile + ".loadout.json", "utf8"));
      assert.equal(loadout.toolAllowlist.includes("read"), true); assert.deepEqual(loadout.spawnable, ["nested"]);
      const unrelated = join(f.dir, "unrelated"); mkdirSync(unrelated); const otherParent = join(unrelated, "root.jsonl"); writeFileSync(otherParent, "");
      const otherCtx = { cwd: unrelated, sessionManager: { getSessionFile: () => otherParent, getSessionId: () => "other", getSessionDir: () => unrelated } };
      const grantPath = running.sessionFile + ".delegation-grant.json", savedGrant = readFileSync(grantPath, "utf8"); unlinkSync(grantPath);
      await assert.rejects(resume({ name: running.name, message: "wrong root", sessionFile: running.sessionFile, loadout, id: "wrong", startTime: Date.now() }, otherCtx, f.deps), /original tree/i);
      writeFileSync(grantPath, savedGrant, { mode: 0o600 });
      const first = await resume({ name: running.name, message: "continue", sessionFile: running.sessionFile, loadout, id: "resume-1", startTime: Date.now() }, f.ctx, f.deps);
      assert.ok(first.running.delegationReservation);
      const afterResume = f.events.filter(x => x === "spawn").length;
      await assert.rejects(resume({ name: running.name, message: "again", sessionFile: running.sessionFile, loadout, id: "resume-2", startTime: Date.now() }, f.ctx, f.deps), /active|uncertain/i);
      assert.equal(f.events.filter(x => x === "spawn").length, afterResume);
      await finishDelegation(first.running.delegationReservation!);
      writeFileSync(running.sessionFile + ".loadout.json", "{}");
      await assert.rejects(resume({ name: running.name, message: "again", sessionFile: running.sessionFile, loadout, id: "resume-3", startTime: Date.now() }, f.ctx, f.deps), /altered/i);
      assert.equal(f.events.filter(x => x === "spawn").length, afterResume);
    } finally {
      if (oldSubagent === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = oldSubagent;
      if (oldGrant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = oldGrant;
      f.cleanup();
    }
  });

  it("serializes parallel production launches before backend mutation", async () => {
    const old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    const f = fixture({}, "rex");
    try {
      mkdirSync(join(f.dir, ".pi")); writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }));
      const { openDelegationTree } = await import("../pi-extension/subagents/delegation-limits.ts");
      await openDelegationTree({ cwd: f.dir, sessionFile: f.parent });
      const outcomes = await Promise.allSettled([launchSubagent(f.params, f.ctx, undefined, f.deps), launchSubagent({ ...f.params, name: "other" }, f.ctx, undefined, f.deps)]);
      assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
      const rejected = outcomes.find(x => x.status === "rejected"); assert.ok(rejected && rejected.status === "rejected"); assert.match(String(rejected.reason), /active/i);
      assert.equal(f.events.filter(x => x === "spawn").length, 1);
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup();
    }
  });

  it("retains uncertain configured dispatch and rejects invalid policy before mutation", async () => {
    const old = process.env.PI_SUBAGENT, grant = process.env.PI_SUBAGENT_TREE_GRANT;
    delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    const f = fixture({}, "rex"), bad = fixture({}, "tmux");
    try {
      for (const item of [f, bad]) mkdirSync(join(item.dir, ".pi"));
      writeFileSync(join(f.dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 2 }));
      f.deps.backend.spawnSurfaceOnePhase = () => { f.events.push("spawn"); throw new Error("uncertain dispatch"); };
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), /uncertain dispatch/);
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), /active/i);
      assert.equal(f.events.filter(e => e === "spawn").length, 1);
      writeFileSync(join(bad.dir, ".pi/subagent-limits.json"), '{"version":1,"maxActive":-1}');
      await assert.rejects(launchSubagent(bad.params, bad.ctx, undefined, bad.deps), /invalid/i);
      assert.ok(!bad.events.some(e => ["create", "send", "spawn"].includes(e)));
    } finally {
      if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old;
      if (grant === undefined) delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = grant;
      f.cleanup(); bad.cleanup();
    }
  });

  it("does not create or dispatch a surface on boundary failure, including pre-created surfaces", async () => {
    for (const precreated of [false, true]) {
      const f = fixture({ sessionMode: "fork" }, "tmux"); const original = fs.readFileSync;
      try {
        fs.readFileSync = ((path: any, ...args: any[]) => { if (String(path).startsWith(f.sessions + "/")) throw Object.assign(new Error("boundary failure"), { code: "EIO" }); return (original as any)(path, ...args); }) as typeof fs.readFileSync;
        syncBuiltinESMExports();
        await assert.rejects(launchSubagent(f.params, f.ctx, precreated ? { surface: "existing" } : undefined, f.deps), /boundary failure/);
        assert.ok(!f.events.some(x => ["create", "wait", "send", "spawn", "register"].includes(x)));
      } finally { fs.readFileSync = original; syncBuiltinESMExports(); f.cleanup(); }
    }
  });

  it("rejects unreadable fork seed before dispatch even if a later read succeeds", async () => {
    const f = fixture({ sessionMode: "fork" }); const original = fs.readFileSync; let failedPath = "";
    try {
      fs.readFileSync = ((path: any, ...args: any[]) => { const p = String(path); if (!failedPath && p.startsWith(f.sessions + "/") && p.endsWith(".jsonl")) { failedPath = p; throw Object.assign(new Error("injected"), { code: "EIO" }); } return (original as any)(path, ...args); }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), /injected/);
      assert.ok(failedPath); assert.ok(countSessionEntryLines(failedPath) > 0); assert.ok(!f.events.includes("spawn") && !f.events.includes("send")); assert.equal(f.registered(), undefined);
    } finally { fs.readFileSync = original; syncBuiltinESMExports(); f.cleanup(); }
  });

  it("gates registration from actual fresh leaf and fanout launch environments", async () => {
    for (const [defs, allowed] of [[{}, false], [{ subagentAgents: ["scout"] }, true], [{ tools: "read,subagent_status" }, true]] as const) {
      const f = fixture(defs);
      try {
        const running = await launchSubagent(f.params, f.ctx, undefined, f.deps);
        if (!allowed) assert.equal(readSubagentLoadout(running.sessionFile)?.toolAllowlist, null);
        assert.equal(statusRegistrationFromCommand(f.command()), allowed);
        assert.match(f.command(), new RegExp(`PI_SUBAGENT_STATUS_ALLOWED=${allowed ? 1 : 0}(?: |$)`));
      } finally { f.cleanup(); }
    }
  });

  it("captures restricted Pi loadout, exact environment, and task/skills on Rex", async () => {
    const f = fixture({ tools: "read,custom", skills: "alpha,beta", model: "model", thinking: "high", body: "identity", systemPromptMode: "append", subagentAgents: ["scout"], autoExit: true });
    try {
      writeFileSync(join(f.root, "custom.ts"), "");
      const r = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      assert.deepEqual(f.events, ["defaults", "artifact-dir", "paths", "session-dir", "backend", "spawn", "register"]);
      assert.equal(r.onePhase, true);
      assert.equal(r.parentSessionId, "parent");
      assert.strictEqual(f.registered(), r);
      const loadout = readSubagentLoadout(r.sessionFile);
      assert.deepEqual(loadout, { agent: "fixture", toolAllowlist: "read,custom,subagent,subagent_message,subagent_stop,subagents_list,subagent_status,ask_question", model: "model", thinking: "high", systemPromptMode: "append", identity: "identity", spawnable: ["scout"], autoExit: true, cwd: f.dir, agentDir: f.agentDir });
      const env = [`PI_CODING_AGENT_DIR=${shellEscape(f.agentDir)}`, `PI_SUBAGENT_ALLOWED=${shellEscape("scout")}`, "PI_SUBAGENT=1", "PI_SUBAGENT_STATUS_ALLOWED=1", `PI_SUBAGENT_NAME=${shellEscape(f.params.name)}`, `PI_SUBAGENT_AGENT=${shellEscape("fixture")}`, "PI_SUBAGENT_AUTO_EXIT=1", `PI_SUBAGENT_SESSION=${shellEscape(r.sessionFile)}`, `PI_SUBAGENT_ID=${shellEscape(r.id)}`, `PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(r.activityFile!)}`, 'PI_SUBAGENT_SURFACE="$REX_BLOCK"'].join(" ");
      const cmd = f.command();
      assert.ok(cmd.startsWith(`cd ${shellEscape(f.dir)} && ${env} pi `));
      assert.ok(cmd.includes(`--no-extensions --tools ${shellEscape(loadout!.toolAllowlist!)} -e ${shellEscape(join(f.root, "custom.ts"))}`));
      assert.ok(cmd.includes(`${shellEscape("")} ${shellEscape("/skill:alpha")} ${shellEscape("/skill:beta")}`));
      assert.ok(cmd.endsWith("; code=$?; echo '__SUBAGENT_DONE_'$code'__'; exit $code"));
      const context = readdirSync(join(f.artifacts, "context"));
      const task = context.find((name) => !name.includes("sysprompt"))!;
      assert.match(readFileSync(join(f.artifacts, "context", task), "utf8"), /do the task/);
      assert.equal(readFileSync(join(f.artifacts, "context", context.find((name) => name.includes("sysprompt"))!), "utf8"), "identity");
      assert.ok(cmd.includes(shellEscape(`@${join(f.artifacts, "context", task)}`)));
    } finally { f.cleanup(); }
  });

  for (const mode of ["fork", "lineage-only"] as const) {
    it(`seeds ${mode} and preserves task delivery and skills`, async () => {
      const f = fixture({ sessionMode: mode, skills: "alpha" });
      try {
        const r = await launchSubagent(f.params, f.ctx, undefined, f.deps);
        const lines = readFileSync(r.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(lines[0].parentSession, f.parent);
        assert.equal(lines[0].cwd, f.dir);
        assert.equal(lines.length, mode === "fork" ? 2 : 1);
        assert.equal(readSubagentLoadout(r.sessionFile)!.toolAllowlist, null);
        assert.ok(!f.command().includes("--no-extensions"));
        assert.ok(f.command().includes(shellEscape("/skill:alpha")));
        if (mode === "fork") {
          assert.ok(f.command().includes(shellEscape(f.params.task)));
          assert.equal(existsSync(join(f.artifacts, "context")), false);
        } else {
          const task = readdirSync(join(f.artifacts, "context"))[0];
          assert.match(readFileSync(join(f.artifacts, "context", task), "utf8"), /do the task/);
          assert.ok(f.command().includes(shellEscape(`@${join(f.artifacts, "context", task)}`)));
        }
      } finally { f.cleanup(); }
    });
  }

  it("captures seeded attempt boundary before dispatch for fork and lineage-only", async () => {
    const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    for (const backend of ["rex", "tmux"]) for (const mode of ["fork", "lineage-only"]) for (const fresh of [false, true]) {
      const f = fixture({ sessionMode: mode }, backend);
      try {
        writeFileSync(f.parent, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG, { ...USER_MSG, id: "last", parentId: "a1" }].map(x => JSON.stringify(x)).join("\n") + "\n");
        const dispatch = () => {
          const file = join(f.sessions, readdirSync(f.sessions).find(x => x.endsWith(".jsonl"))!);
          if (fresh) appendFileSync(file, JSON.stringify(ASSISTANT_MSG_2) + "\n");
        };
        f.deps.backend.spawnSurfaceOnePhase = () => { dispatch(); return "rex-surface"; };
        f.deps.backend.sendLongCommand = () => { dispatch(); };
        const running = await launchSubagent(f.params, f.ctx, undefined, f.deps);
        const contents = readFileSync(running.sessionFile, "utf8");
        if (mode === "fork") assert.match(contents, /Here is my plan/);
        const signal = new AbortController().signal;
        const result = await watchSubagent(running, signal, {
          getExitProbe: () => backend === "rex" ? () => 0 : null, getModuleAbortSignal: () => signal,
          pollForExit: async () => ({ exitCode: 0, ...(backend === "rex" ? { completionEvidence: "exit-probe" as const } : {}) }), observeRunningSubagent: () => {},
          deliverPendingQuestion: () => {}, readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }),
          closeSurface: () => {}, remove: () => {}, release: () => {},
        });
        assert.equal(result.output, fresh ? "Updated plan with details." : undefined);
        assert.equal(result.outputKind, fresh ? "assistant" : "missing");
        const publication = publishWatchedResult(running, result, { resumed: false }, () => {});
        assert.equal(readAttemptResult(publication.resultRef, running).outcome, fresh ? "complete" : "unknown");
      } finally { f.cleanup(); }
    }
  });

  it("uses shell delay only for newly created surfaces, and registers after send", async () => {
    for (const precreated of [false, true]) {
      const f = fixture({}, "tmux");
      try {
        const r = await launchSubagent(f.params, f.ctx, precreated ? { surface: "existing" } : undefined, f.deps);
        assert.deepEqual(f.events, precreated ? ["defaults", "artifact-dir", "paths", "session-dir", "send", "register"] : ["defaults", "artifact-dir", "paths", "session-dir", "backend", "create", "wait", "send", "register"]);
        assert.equal(r.surface, precreated ? "existing" : "shell-surface");
        assert.equal(f.surface(), r.surface);
        assert.equal(r.onePhase, false);
        assert.ok(f.command().includes(`PI_SUBAGENT_SURFACE=${shellEscape(r.surface)}`));
        assert.ok(f.command().endsWith("; echo '__SUBAGENT_DONE_'$?'__'"));
      } finally { f.cleanup(); }
    }
  });

  it("retains inherited Claude command and sentinel", async () => {
    const f = fixture({ cli: "claude", model: "claude-model", body: "claude identity" });
    try {
      mkdirSync(join(f.root, "plugin"));
      const r = await launchSubagent(f.params, f.ctx, undefined, f.deps);
      assert.equal(r.cli, "claude");
      assert.equal(r.sentinelFile, `/tmp/pi-claude-${r.id}-done`);
      assert.equal(f.command(), `cd ${shellEscape(f.dir)} && PI_SUBAGENT_STATUS_ALLOWED=0 PI_CLAUDE_SENTINEL=${shellEscape(r.sentinelFile!)} claude --dangerously-skip-permissions --plugin-dir ${shellEscape(join(f.root, "plugin"))} --model ${shellEscape("claude-model")} --append-system-prompt ${shellEscape("claude identity")} ${shellEscape(f.params.task)}; code=$?; echo '__SUBAGENT_DONE_'$code'__'; exit $code`);
      assert.deepEqual(f.events, ["defaults", "artifact-dir", "paths", "session-dir", "backend", "spawn", "register"]);
      assert.equal(existsSync(loadoutSidecarPath(r.sessionFile)), false);
    } finally { f.cleanup(); }
  });

  it("preserves seeding, Rex dispatch, and post-dispatch registration failures", async () => {
    for (const failure of ["seed", "rex", "register"] as const) {
      const f = fixture(failure === "seed" ? { sessionMode: "fork" } : {}, failure === "seed" ? "tmux" : "rex");
      try {
        const error = new Error(`${failure} failed`);
        if (failure === "seed") rmSync(f.parent);
        if (failure === "rex") f.deps.backend.spawnSurfaceOnePhase = () => { f.events.push("spawn"); throw error; };
        if (failure === "register") f.deps.register = () => { f.events.push("register"); throw error; };
        await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), failure === "seed" ? /ENOENT/ : (err: unknown) => err === error);
        assert.deepEqual(f.events, failure === "seed" ? ["defaults", "artifact-dir", "paths", "session-dir"] : failure === "rex" ? ["defaults", "artifact-dir", "paths", "session-dir", "backend", "spawn"] : ["defaults", "artifact-dir", "paths", "session-dir", "backend", "spawn", "register"]);
        assert.equal(existsSync(f.artifacts), failure !== "seed");
        if (failure === "register") assert.equal(f.surface(), "rex-surface");
        assert.equal(f.registered(), undefined);
      } finally { f.cleanup(); }
    }
  });

  it("propagates failures in order without registering or cleaning allocated surfaces", async () => {
    for (const failure of ["session", "wait", "dispatch"] as const) {
      const f = fixture({}, "tmux");
      try {
        if (failure === "session") f.ctx.sessionManager.getSessionFile = () => null as any;
        if (failure === "wait") f.deps.waitForShell = async () => { f.events.push("wait"); throw new Error("wait failed"); };
        if (failure === "dispatch") f.deps.backend.sendLongCommand = () => { f.events.push("send"); throw new Error("send failed"); };
        await assert.rejects(launchSubagent(f.params, f.ctx, undefined, f.deps), failure === "session" ? /No session file/ : failure === "wait" ? /wait failed/ : /send failed/);
        assert.deepEqual(f.events, failure === "session" ? ["defaults"] : failure === "wait" ? ["defaults", "artifact-dir", "paths", "session-dir", "backend", "create", "wait"] : ["defaults", "artifact-dir", "paths", "session-dir", "backend", "create", "wait", "send"]);
        assert.equal(existsSync(f.artifacts), failure === "dispatch");
      } finally { f.cleanup(); }
    }
  });
});

// --- Helpers ---

function createTestDir(): string {
  return mkdtempSync(join(tmpdir(), "subagents-test-"));
}

function createSessionFile(dir: string, entries: object[]): string {
  const file = join(dir, "test-session.jsonl");
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, content);
  return file;
}

function withTempDir(run: (dir: string) => void) {
  const dir = createTestDir();
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createMockExtensionApi() {
  const registeredTools: Array<any> = [];
  const registeredCommands: Array<any> = [];
  const registeredMessageRenderers: Array<any> = [];
  const sentUserMessages: string[] = [];
  const sentMessages: Array<any> = [];
  return {
    registeredTools,
    registeredCommands,
    registeredMessageRenderers,
    sentUserMessages,
    sentMessages,
    api: {
      on() {},
      registerTool(tool: any) {
        registeredTools.push(tool);
      },
      registerCommand(name: string, command: any) {
        registeredCommands.push({ name, ...command });
      },
      registerMessageRenderer(name: string, renderer: any) {
        registeredMessageRenderers.push({ name, renderer });
      },
      registerShortcut() {},
      sendUserMessage(message: string) {
        sentUserMessages.push(message);
      },
      sendMessage(message: any, options?: any) {
        sentMessages.push({ message, options });
      },
      getAllTools() {
        return [];
      },
    } as any,
  };
}

// Feed the actual generated child capability assignment into the real initializer,
// starting from an inherited grant to detect a missing explicit deny.
function statusRegistrationFromCommand(command: string): boolean {
  const previousChild = process.env.PI_SUBAGENT;
  const previousGrant = process.env.PI_SUBAGENT_STATUS_ALLOWED;
  try {
    process.env.PI_SUBAGENT = "1";
    process.env.PI_SUBAGENT_STATUS_ALLOWED = "1";
    const assignment = /(?:^|\s)PI_SUBAGENT_STATUS_ALLOWED=([01])(?:\s|$)/.exec(command);
    if (assignment) process.env.PI_SUBAGENT_STATUS_ALLOWED = assignment[1];
    const mock = createMockExtensionApi();
    subagentsModule.default(mock.api);
    return mock.registeredTools.some(t => t.name === "subagent_status");
  } finally {
    restoreEnvVar("PI_SUBAGENT", previousChild);
    restoreEnvVar("PI_SUBAGENT_STATUS_ALLOWED", previousGrant);
  }
}

function restoreEnvVar(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

function withMockedNow<T>(now: number, fn: () => T): T {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return fn();
  } finally {
    Date.now = originalNow;
  }
}

function writeAgentFile(
  agentsDir: string,
  name: string,
  frontmatter: string,
  body = "You are a test agent.",
) {
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`);
}

async function withIsolatedAgentEnv(
  fn: (paths: {
    projectDir: string;
    projectAgentsDir: string;
    globalDir: string;
    globalAgentsDir: string;
  }) => Promise<void> | void,
) {
  const root = createTestDir();
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const projectDir = join(root, "project");
  const projectAgentsDir = join(projectDir, ".pi", "agents");
  const globalDir = join(root, "global");
  const globalAgentsDir = join(globalDir, "agents");

  mkdirSync(projectAgentsDir, { recursive: true });
  mkdirSync(globalAgentsDir, { recursive: true });
  process.chdir(projectDir);
  process.env.PI_CODING_AGENT_DIR = globalDir;

  try {
    await fn({ projectDir, projectAgentsDir, globalDir, globalAgentsDir });
  } finally {
    process.chdir(previousCwd);
    restoreEnvVar("PI_CODING_AGENT_DIR", previousAgentDir);
    rmSync(root, { recursive: true, force: true });
  }
}
const SESSION_HEADER = { type: "session", id: "sess-001", version: 3 };
const MODEL_CHANGE = { type: "model_change", id: "mc-001", parentId: null };
const USER_MSG = {
  type: "message",
  id: "user-001",
  parentId: "mc-001",
  message: {
    role: "user",
    content: [{ type: "text", text: "Hello, plan something" }],
  },
};
const ASSISTANT_MSG = {
  type: "message",
  id: "asst-001",
  parentId: "user-001",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Here is my plan..." }],
  },
};
const ASSISTANT_MSG_2 = {
  type: "message",
  id: "asst-002",
  parentId: "asst-001",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Let me think..." },
      { type: "text", text: "Updated plan with details." },
    ],
  },
};
const TOOL_RESULT = {
  type: "message",
  id: "tool-001",
  parentId: "asst-001",
  message: {
    role: "toolResult",
    toolCallId: "tc-001",
    toolName: "bash",
    content: [{ type: "text", text: "output here" }],
  },
};

// --- Tests ---

describe("session.ts", () => {
  let dir: string;

  before(() => {
    dir = createTestDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("getLeafId", () => {
    it("returns last entry id", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      assert.equal(getLeafId(file), "asst-001");
    });

    it("returns null for empty file", () => {
      const file = join(dir, "empty.jsonl");
      writeFileSync(file, "");
      assert.equal(getLeafId(file), null);
    });
  });

  describe("getNewEntries", () => {
    it("returns entries after a given line", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 2);
      assert.equal(entries[0].id, "user-001");
      assert.equal(entries[1].id, "asst-001");
    });

    it("returns empty array when no new entries", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 0);
    });

    it("countSessionEntryLines matches getNewEntries(0).length without parsing", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      assert.equal(countSessionEntryLines(file), getNewEntries(file, 0).length);
      assert.equal(countSessionEntryLines(file), 4);
    });

    it("countSessionEntryLines ignores blank lines and rejects missing files", () => {
      const file = join(dir, "blanks.jsonl");
      writeFileSync(file, JSON.stringify({ type: "session", id: "x" }) + "\n\n\n");
      assert.equal(countSessionEntryLines(file), 1);
      assert.throws(() => countSessionEntryLines(join(dir, "does-not-exist.jsonl")), /ENOENT/);
    });
  });

  describe("getSessionId / resolveSessionFileById", () => {
    function writeSession(d: string, fname: string, id: string): string {
      const p = join(d, fname);
      writeFileSync(p, JSON.stringify({ type: "session", id, version: 3 }) + "\n");
      return p;
    }

    // The resolver caches an id→file index per root; reset it so each test
    // builds a fresh index from the current on-disk state.
    beforeEach(() => {
      resetSessionIndexCache();
    });

    it("reads the header id from a session file", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG]);
      assert.equal(getSessionId(file), "sess-001");
    });

    it("returns null for a file without a session header", () => {
      const file = createSessionFile(dir, [USER_MSG]);
      assert.equal(getSessionId(file), null);
    });

    it("resolves a session file by exact id under the root", () => {
      const a = writeSession(dir, "a.jsonl", "019f-aaaa");
      writeSession(dir, "b.jsonl", "019f-bbbb");
      assert.equal(resolveSessionFileById("019f-aaaa", dir), a);
    });

    it("resolves a session file by id prefix", () => {
      const a = writeSession(dir, "p.jsonl", "019f-prefix-match");
      assert.equal(resolveSessionFileById("019f-prefix", dir), a);
    });

    it("returns null when no session matches", () => {
      writeSession(dir, "c.jsonl", "abc");
      assert.equal(resolveSessionFileById("zzz", dir), null);
    });

    it("picks up newly added sessions on repeat calls without a reset", () => {
      // Prime the index (first call builds it).
      writeSession(dir, "first.jsonl", "id-first");
      assert.equal(resolveSessionFileById("id-first", dir) !== null, true);
      // Add a new session AFTER the index was built — no reset. The resolver's
      // cheap refresh should index it.
      const b = writeSession(dir, "second.jsonl", "id-second");
      assert.equal(resolveSessionFileById("id-second", dir), b);
    });
  });

  describe("subagent loadout snapshot", () => {
    const sample: SubagentLoadout = {
      agent: "worker",
      toolAllowlist: "read,write,edit,safe_bash,web_search,subagent,ask_question",
      model: "openrouter/z-ai/glm-5.2",
      thinking: "medium",
      systemPromptMode: "append",
      identity: "You are a worker agent.",
      spawnable: ["scout", "researcher"],
      autoExit: true,
      cwd: "/work/dir",
      agentDir: "/home/u/.pi/agent",
    };

    it("writes the sidecar next to the session file", () => {
      const sf = join(dir, "s1.jsonl");
      writeSubagentLoadout(sf, sample);
      assert.equal(loadoutSidecarPath(sf), sf + ".loadout.json");
      assert.ok(existsSync(sf + ".loadout.json"));
    });

    it("round-trips the full loadout", () => {
      const sf = join(dir, "s2.jsonl");
      writeSubagentLoadout(sf, sample);
      assert.deepEqual(readSubagentLoadout(sf), sample);
    });

    it("returns null when the sidecar is absent", () => {
      assert.equal(readSubagentLoadout(join(dir, "missing.jsonl")), null);
    });

    it("returns null when the sidecar is corrupt", () => {
      const sf = join(dir, "s3.jsonl");
      writeFileSync(sf + ".loadout.json", "not json{", "utf8");
      assert.equal(readSubagentLoadout(sf), null);
    });
  });

  describe("subagent name registry", () => {
    it("registers and resolves a name to its session file", () => {
      const adir = join(dir, "art-1");
      registerName(adir, "worker", { sessionFile: "/s/worker.jsonl", sessionId: "id-worker" });
      const entry = resolveNameInRegistry(adir, "worker");
      assert.deepEqual(entry, { sessionFile: "/s/worker.jsonl", sessionId: "id-worker" });
      assert.ok(existsSync(nameRegistryPath(adir)));
    });

    it("accumulates multiple names and overwrites on re-register", () => {
      const adir = join(dir, "art-2");
      registerName(adir, "scout", { sessionFile: "/s/scout.jsonl", sessionId: "id-scout" });
      registerName(adir, "scout-2", { sessionFile: "/s/scout2.jsonl", sessionId: "id-scout2" });
      const reg = readNameRegistry(adir);
      assert.deepEqual(Object.keys(reg).sort(), ["scout", "scout-2"]);
      // Overwrite scout with a new session file.
      registerName(adir, "scout", { sessionFile: "/s/scout-new.jsonl", sessionId: "id-scout-new" });
      assert.equal(resolveNameInRegistry(adir, "scout")!.sessionFile, "/s/scout-new.jsonl");
    });

    it("returns null for unknown names and {} for a missing/corrupt registry", () => {
      const adir = join(dir, "art-3");
      assert.equal(resolveNameInRegistry(adir, "nope"), null);
      assert.deepEqual(readNameRegistry(adir), {});
      mkdirSync(adir, { recursive: true });
      writeFileSync(nameRegistryPath(adir), "not json{", "utf8");
      assert.deepEqual(readNameRegistry(adir), {});
    });
  });

  describe("findLastAssistantMessage", () => {
    it("finds last assistant text", () => {
      const entries = [USER_MSG, ASSISTANT_MSG, ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips thinking blocks, gets text only", () => {
      const entries = [ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips tool results", () => {
      const entries = [ASSISTANT_MSG, TOOL_RESULT] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Here is my plan...");
    });

    it("returns null when no assistant messages", () => {
      const entries = [USER_MSG] as any[];
      assert.equal(findLastAssistantMessage(entries), null);
    });

    it("returns null for empty array", () => {
      assert.equal(findLastAssistantMessage([]), null);
    });

    it("skips empty assistant messages and returns real content above", () => {
      const realMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Real summary content." }],
        },
      };
      const emptyMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
        },
      };
      const entries = [realMsg, emptyMsg] as any[];
      assert.equal(findLastAssistantMessage(entries), "Real summary content.");
    });

    it("surfaces errorMessage when last assistant ended with stopReason=error and no text", () => {
      // Reproduces the overload-exhaustion case: an earlier turn looked
      // normal, then the provider went 529 and auto-retry gave up. Without
      // the errorMessage fallback we'd return the stale earlier summary and
      // the orchestrator would believe the subagent completed.
      const earlierGood = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Investigating the bug..." }],
        },
      };
      const overloadError = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Anthropic 529 Overloaded after 3 retries",
        },
      };
      const entries = [earlierGood, overloadError] as any[];
      assert.equal(
        findLastAssistantMessage(entries),
        "Subagent error: Anthropic 529 Overloaded after 3 retries",
      );
    });

    it("prefers text content even when an error stopReason is set", () => {
      // If the model produced text before the error (rare but possible), we
      // prefer the actual content over the synthetic error fallback.
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Here is partial output." }],
          stopReason: "error",
          errorMessage: "stream interrupted",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), "Here is partial output.");
    });

    it("does not invent a summary for a stop=error message with no errorMessage", () => {
      const msg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
        },
      };
      assert.equal(findLastAssistantMessage([msg] as any[]), null);
    });
  });

  describe("appendBranchSummary", () => {
    it("appends valid branch_summary entry", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      const id = appendBranchSummary(file, "user-001", "asst-001", "The plan was created.");

      assert.ok(id, "should return an id");
      assert.equal(typeof id, "string");

      // Read back and verify
      const lines = readFileSync(file, "utf8").trim().split("\n");
      assert.equal(lines.length, 4); // 3 original + 1 summary

      const summary = JSON.parse(lines[3]);
      assert.equal(summary.type, "branch_summary");
      assert.equal(summary.id, id);
      assert.equal(summary.parentId, "user-001");
      assert.equal(summary.fromId, "asst-001");
      assert.equal(summary.summary, "The plan was created.");
      assert.ok(summary.timestamp);
    });

    it("uses branchPointId as fromId fallback", () => {
      const file = createSessionFile(dir, [SESSION_HEADER]);
      appendBranchSummary(file, "branch-pt", null, "summary");

      const lines = readFileSync(file, "utf8").trim().split("\n");
      const summary = JSON.parse(lines[1]);
      assert.equal(summary.fromId, "branch-pt");
    });
  });

  describe("copySessionFile", () => {
    it("creates a copy with different path", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG]);
      const copyDir = join(dir, "copies");
      mkdirSync(copyDir, { recursive: true });
      const copy = copySessionFile(file, copyDir);

      assert.notEqual(copy, file);
      assert.ok(copy.endsWith(".jsonl"));
      assert.equal(readFileSync(copy, "utf8"), readFileSync(file, "utf8"));
    });
  });

  describe("seedSubagentSessionFile", () => {
    it("creates a lineage-only child session with parent linkage and no copied turns", () => {
      const parentFile = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const childFile = join(dir, "lineage-child.jsonl");

      seedSubagentSessionFile({
        mode: "lineage-only",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/child-cwd",
      });

      const lines = readFileSync(childFile, "utf8").trim().split("\n");
      assert.equal(lines.length, 1);

      const header = JSON.parse(lines[0]);
      assert.equal(header.type, "session");
      assert.equal(header.parentSession, parentFile);
      assert.equal(header.cwd, "/tmp/child-cwd");
    });

    it("creates a forked child session with copied context before the triggering user turn", () => {
      const parentFile = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const childFile = join(dir, "fork-child.jsonl");

      seedSubagentSessionFile({
        mode: "fork",
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/fork-child-cwd",
      });

      const entries = readFileSync(childFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(entries.length, 2);
      assert.equal(entries[0].type, "session");
      assert.equal(entries[0].parentSession, parentFile);
      assert.equal(entries[0].cwd, "/tmp/fork-child-cwd");
      assert.equal(entries[1].type, "model_change");
      assert.equal(entries.some((entry) => entry.type === "session" && entry.parentSession !== parentFile), false);
      assert.equal(entries.some((entry) => entry.type === "message"), false);
    });
  });

  describe("mergeNewEntries", () => {
    it("appends new entries from source to target", () => {
      // Source starts with same base (2 entries), then has 1 new entry
      const sourceFile = join(dir, "merge-source.jsonl");
      const targetFile = join(dir, "merge-target.jsonl");
      writeFileSync(
        sourceFile,
        [SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      writeFileSync(
        targetFile,
        [SESSION_HEADER, USER_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );

      // Merge entries after line 2 (the shared base)
      const merged = mergeNewEntries(sourceFile, targetFile, 2);
      assert.equal(merged.length, 1);
      assert.equal(merged[0].id, "asst-001");

      // Target should now have 3 entries
      const targetLines = readFileSync(targetFile, "utf8").trim().split("\n");
      assert.equal(targetLines.length, 3);
    });
  });

  describe("summarizeSessionStats", () => {
    const asstWithUsage = (id: string, opts: {
      model?: string;
      tools?: string[];
      usage?: Record<string, unknown>;
    }) => ({
      type: "message",
      id,
      parentId: "user-001",
      message: {
        role: "assistant",
        ...(opts.model ? { model: opts.model } : {}),
        content: [
          { type: "text", text: "ok" },
          ...(opts.tools ?? []).map((name, i) => ({ type: "toolCall", name, id: `${id}-tc${i}` })),
        ],
        ...(opts.usage ? { usage: opts.usage } : {}),
      },
    });

    it("aggregates tokens/cost cumulatively and tracks last context size", () => {
      const file = createSessionFile(dir, [
        SESSION_HEADER,
        { type: "model_change", id: "mc-001", parentId: null, modelId: "claude-sonnet-4-6" },
        USER_MSG,
        asstWithUsage("a1", {
          tools: ["read", "grep"],
          usage: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 200, totalTokens: 1350, cost: { total: 0.01 } },
        }),
        asstWithUsage("a2", {
          tools: ["write"],
          usage: { input: 30, output: 70, cacheRead: 2000, cacheWrite: 0, totalTokens: 3500, cost: { total: 0.02 } },
        }),
      ]);
      const stats = summarizeSessionStats(file)!;
      assert.equal(stats.model, "claude-sonnet-4-6");
      assert.equal(stats.toolCount, 3);
      assert.equal(stats.inputTokens, 130);
      assert.equal(stats.outputTokens, 120);
      assert.equal(stats.cacheReadTokens, 3000);
      assert.equal(stats.cacheWriteTokens, 200);
      // contextTokens is the LAST assistant turn's totalTokens, not the sum.
      assert.equal(stats.contextTokens, 3500);
      assert.ok(Math.abs(stats.cost - 0.03) < 1e-9);
    });

    it("prefers per-message model over model_change", () => {
      const file = createSessionFile(dir, [
        SESSION_HEADER,
        { type: "model_change", id: "mc-001", parentId: null, modelId: "claude-haiku-4-5" },
        asstWithUsage("a1", { model: "claude-sonnet-4-6", usage: { totalTokens: 10, cost: { total: 0 } } }),
      ]);
      assert.equal(summarizeSessionStats(file)!.model, "claude-sonnet-4-6");
    });

    it("handles missing usage gracefully", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      const stats = summarizeSessionStats(file)!;
      assert.equal(stats.toolCount, 0);
      assert.equal(stats.inputTokens, 0);
      assert.equal(stats.cost, 0);
      assert.equal(stats.contextTokens, 0);
    });

    it("returns null for an unreadable file", () => {
      assert.equal(summarizeSessionStats(join(dir, "does-not-exist.jsonl")), null);
    });
  });
});

describe("status.ts", () => {
  it("parses strict config objects", () => {
    const disabled = parseStatusConfig({ status: { enabled: false } });

    assert.deepEqual(disabled, {
      enabled: false,
      lineLimit: 4,
      compactionWatch: { enabled: true, warnAt: 6, ceilingAt: 20 },
    });
  });

  it("loads a valid config file", () => {
    const examplePath = fileURLToPath(new URL("../config.json.example", import.meta.url));
    const config = loadStatusConfig(examplePath);

    assert.deepEqual(config, {
      enabled: true,
      lineLimit: 4,
      compactionWatch: { enabled: true, warnAt: 6, ceilingAt: 20 },
    });
  });

  it("loads the shared example when local config is absent", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      const config = loadStatusConfig(join(dir, "config.json"), examplePath);

      assert.deepEqual(config, {
        enabled: true,
        lineLimit: 4,
        compactionWatch: { enabled: true, warnAt: 6, ceilingAt: 20 },
      });
    });
  });

  it("parses compactionWatch overrides and rejects invalid shapes", () => {
    const custom = parseStatusConfig({
      status: { enabled: true },
      compactionWatch: { warnAt: 2, ceilingAt: 3 },
    });
    assert.deepEqual(custom.compactionWatch, { enabled: true, warnAt: 2, ceilingAt: 3 });

    assert.throws(
      () => parseStatusConfig({ status: { enabled: true }, compactionWatch: { warnAt: 5, ceilingAt: 5 } }),
      /compactionWatch\.ceilingAt must be greater/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true }, compactionWatch: { bogus: 1 } }),
      /compactionWatch has unsupported key\(s\): bogus/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true }, compactionWatch: { warnAt: 0 } }),
      /compactionWatch\.warnAt must be a positive integer/,
    );
  });

  it("fails fast for invalid config shapes", () => {
    assert.throws(
      () => parseStatusConfig({ status: { enabled: "false" } }),
      /status\.enabled must be a boolean/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true, defaultCadenceSeconds: 60 } }),
      /status has unsupported key\(s\): defaultCadenceSeconds/,
    );
  });

  it("reports when neither local nor shared config exists", () => {
    withTempDir((dir) => {
      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), join(dir, "config.json.example")),
        /Missing subagent status config\. Expected .*config\.json.*or.*config\.json\.example/,
      );
    });
  });

  it("reports invalid JSON from the shared example path", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(examplePath, "{\n");

      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), examplePath),
        /Invalid JSON in subagent config .*config\.json\.example/,
      );
    });
  });

  it("fails on invalid local config instead of falling back to the shared example", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const examplePath = join(dir, "config.json.example");
      writeFileSync(configPath, "{\n");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      assert.throws(
        () => loadStatusConfig(configPath, examplePath),
        /Invalid JSON in subagent config .*config\.json/,
      );
    });
  });

  it("keeps a missing snapshot as starting until the fixed watchdog threshold", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    assert.equal(classifyStatus(state, 60_999).kind, "starting");
    const stalled = classifyStatus(state, 61_000);
    assert.equal(stalled.kind, "stalled");
    assert.equal(stalled.statusLabel, null);
  });

  it("classifies active snapshots without aging into stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
      latestEvent: "tool_execution_start",
    }, 5_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.activityLabel, "bash");
    assert.equal(snapshot.activeDurationText, "3m");
  });

  it("classifies waiting snapshots as healthy idle without becoming stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.waitingDurationText, "3m");
  });

  it("uses elapsed-only fallback for claude-backed subagents", () => {
    const state = createStatusState({ source: "claude", startTimeMs: 0 });
    const snapshot = classifyStatus(state, 125_000);

    assert.equal(snapshot.kind, "running");
    assert.equal(snapshot.elapsedText, "2m");
  });

  it("detects stalled transitions and recovery", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    let advanced = advanceStatusState(state, 95_000);
    assert.equal(advanced.transition, "stalled");
    assert.equal(advanced.snapshot.kind, "stalled");

    state = observeStatus(advanced.nextState, {
      snapshot: "present",
      updatedAt: 96_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 96_000,
      latestEvent: "agent_end",
    }, 96_000);
    advanced = advanceStatusState(state, 97_000);
    assert.equal(advanced.transition, "recovered");
    assert.equal(advanced.snapshot.kind, "waiting");
  });

  it("keeps the last healthy kind during transient snapshot loss", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 5_000,
    }, 5_000);
    state = advanceStatusState(state, 6_000).nextState;
    state = observeStatus(state, { snapshot: "missing" }, 10_000);

    const snapshot = classifyStatus(state, 20_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("forces an active state to waiting after interrupt", () => {
    const now = 20_000;
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);

    assert.equal(classifyStatus(state, now).kind, "active");

    const forced = forceStatusAfterInterrupt(state, now);
    const snapshot = classifyStatus(forced, now);

    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");
    assert.equal(snapshot.waitingDurationText, "0s");
    assert.equal(forced.activeNow, false);
  });

  it("orders same-millisecond snapshots by sequence", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 10_000,
      activityLabel: "bash",
    }, 10_000);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 3,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_001);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.latestEvent, "agent_end");
  });

  it("recovers from a transient snapshot read failure with the same valid snapshot", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = observeStatus(state, { snapshot: "missing" }, 10_000);
    assert.equal(classifyStatus(state, 10_000).statusLabel, null);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 11_000);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("ignores stale and exact old snapshots after interrupt and accepts newer snapshots", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = forceStatusAfterInterrupt(state, 20_000);

    const stale = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 21_000);
    let snapshot = classifyStatus(stale, 21_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const sameTimestamp = observeStatus(stale, {
      snapshot: "present",
      updatedAt: 20_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 20_000,
      activityLabel: "bash",
    }, 22_000);
    snapshot = classifyStatus(sameTimestamp, 22_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const resumed = observeStatus(sameTimestamp, {
      snapshot: "present",
      sequence: 2,
      updatedAt: 25_000,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 25_000,
      activityLabel: "streaming",
    }, 25_000);
    snapshot = classifyStatus(resumed, 25_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(resumed.activeScope, "streaming");
  });

  it("normalizes and truncates long newline-heavy names", () => {
    const longName = `Worker\n\n${"very-long-name-".repeat(12)}`;
    const stalledState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "missing" },
      1_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 299_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 299_000,
        activityLabel: "write",
      },
      299_000,
    );
    const line = formatStatusLine(longName, classifyStatus(stalledState, 240_000));
    const recovered = formatTransitionLine(longName, classifyStatus(activeState, 300_000), "recovered");

    assert.doesNotMatch(line, /\n/);
    assert.doesNotMatch(recovered, /\n/);
    assert.ok(line.length <= 120, `expected bounded line length, got ${line.length}`);
    assert.ok(recovered.length <= 120, `expected bounded line length, got ${recovered.length}`);
  });

  it("caps visible status lines and reports overflow consistently", () => {
    const waitingState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "present", updatedAt: 180_000, sequence: 1, phase: "waiting", waitingSince: 180_000 },
      180_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 419_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 419_000,
        activityLabel: "bash",
      },
      419_000,
    );
    const waitingLine = formatStatusLine("Worker", classifyStatus(waitingState, 300_000));
    const recoveredLine = formatTransitionLine("Worker", classifyStatus(activeState, 420_000), "recovered");
    const lines = [waitingLine, recoveredLine, "Scout running 2m.", "Reviewer running 4m.", "Planner running 6m."];
    const capped = capStatusLines(lines, 3);
    const aggregate = formatStatusAggregate(lines, 3);

    assert.equal(waitingLine, "Worker running 5m, waiting 2m.");
    assert.equal(recoveredLine, "Worker running 7m, recovered; active (bash 1s).");
    assert.deepEqual(capped.visibleLines, [waitingLine, recoveredLine, "Scout running 2m."]);
    assert.equal(capped.overflow, 2);
    assert.match(aggregate, /^Subagent status:/);
    assert.match(aggregate, /\+2 more running\./);
    assert.doesNotMatch(aggregate, /\/tmp|\.jsonl/);
  });
});

describe("subagent discovery", () => {
  const testApi = (subagentsModule as any).__test__;

  it("loads session-mode from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "lineage-mode-test-agent",
        [
          "name: lineage-mode-test-agent",
          "model: anthropic/test-lineage",
          "session-mode: lineage-only",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("lineage-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, "lineage-only");
    });
  });

  it("loads explicit interactive flag from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-true-test-agent",
        [
          "name: interactive-true-test-agent",
          "model: anthropic/test-interactive-true",
          "interactive: true",
        ].join("\n"),
      );
      writeAgentFile(
        projectAgentsDir,
        "interactive-false-test-agent",
        [
          "name: interactive-false-test-agent",
          "model: anthropic/test-interactive-false",
          "interactive: false",
        ].join("\n"),
      );

      const loadedTrue = testApi.loadAgentDefaults("interactive-true-test-agent");
      assert.equal(loadedTrue?.interactive, true);

      const loadedFalse = testApi.loadAgentDefaults("interactive-false-test-agent");
      assert.equal(loadedFalse?.interactive, false);
    });
  });

  it("leaves interactive undefined when not set in frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-unset-test-agent",
        [
          "name: interactive-unset-test-agent",
          "model: anthropic/test-interactive-unset",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("interactive-unset-test-agent");
      assert.equal(loaded?.interactive, undefined);
    });
  });

  it("resolveEffectiveInteractive defaults to the inverse of auto-exit", () => {
    // Autonomous agents (auto-exit: true) are NOT interactive — parent gets stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: true }),
      false,
    );
    // Agents without auto-exit ARE interactive — parent does not receive status transition pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: false }),
      true,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, {}),
      true,
    );
    // Bare spawn with no agent defs (e.g. /iterate fork) is interactive by default.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, null),
      true,
    );
  });

  it("resolveEffectiveInteractive honors explicit frontmatter over the auto-exit default", () => {
    // Autonomous agent that still wants to be treated as interactive.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { autoExit: true, interactive: true },
      ),
      true,
    );
    // Non-auto-exit agent that opts back into stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { interactive: false },
      ),
      false,
    );
  });

  it("bundled scout/researcher/worker all resolve as non-interactive (auto-exit)", () => {
    for (const name of ["scout", "researcher", "worker"]) {
      const defs = testApi.loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(
        testApi.resolveEffectiveInteractive({ name, task: "" }, defs),
        false,
        `${name} should resolve as non-interactive (autonomous, auto-exit)`,
      );
    }
  });

  it("worker is granted the spawning toolset restricted to scout and researcher", async () => {
    await withIsolatedAgentEnv(() => {
      const worker = testApi.loadAgentDefaults("worker");
      assert.ok(worker, "expected bundled worker to be discoverable");
      assert.deepEqual(worker.subagentAgents, ["scout", "researcher"]);

      const allowlist = testApi.buildSubagentToolAllowlist(worker.tools, { grantSpawning: true });
      assert.ok(allowlist, "expected an allowlist");
      const tools = new Set(allowlist!.split(","));
      for (const t of ["subagent", "subagent_message", "subagent_stop", "subagents_list", "subagent_status"]) {
        assert.ok(tools.has(t), `expected spawning tool ${t} in worker allowlist`);
      }
      assert.ok(tools.has("bash"), "expected worker to keep bash");
      assert.equal(tools.has("web_search"), false, "worker should not require external web search");
      assert.equal(tools.has("web_fetch"), false, "worker should not require external web fetch");
      assert.equal(worker.model, undefined, "worker should not pin a model");
      assert.equal(worker.thinking, undefined, "worker should not pin a thinking level");
    });
  });

  it("scout and researcher are not granted spawning tools", () => {
    for (const name of ["scout", "researcher"]) {
      const defs = testApi.loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(defs.subagentAgents, undefined, `${name} should not declare subagent_agents`);
      assert.ok(!(testApi.buildSubagentToolAllowlist(defs.tools, { grantSpawning: false }) ?? "").split(",").includes("subagent_status"));
    }
  });

  it("getToolExtensionPath maps custom tools and skips built-ins", () => {
    assert.equal(testApi.getToolExtensionPath("read"), undefined);
    assert.equal(testApi.getToolExtensionPath("bash"), undefined);
    assert.ok(testApi.getToolExtensionPath("safe_bash")?.endsWith("tools/safe-bash.ts"));
    // Spawning tools are registered by this extension itself.
    assert.ok(testApi.getToolExtensionPath("subagent")?.endsWith("index.ts"));
    assert.ok(testApi.getToolExtensionPath("subagent_status")?.endsWith("index.ts"));
  });

  it("ignores invalid session-mode values", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "invalid-mode-test-agent",
        [
          "name: invalid-mode-test-agent",
          "model: anthropic/test-invalid",
          "session-mode: sideways",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("invalid-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, undefined);
    });
  });

  it("resolves session mode from frontmatter (standalone default)", () => {
    assert.equal(testApi.resolveEffectiveSessionMode({ name: "A", task: "T" }, null), "standalone");
    assert.equal(
      testApi.resolveEffectiveSessionMode({ name: "A", task: "T" }, { sessionMode: "lineage-only" }),
      "lineage-only",
    );
    assert.equal(
      testApi.resolveEffectiveSessionMode({ name: "A", task: "T" }, { sessionMode: "fork" }),
      "fork",
    );
  });

  it("resolves launch behavior for standalone, lineage-only, and fork modes", () => {
    assert.deepEqual(testApi.resolveLaunchBehavior({ name: "A", task: "T" }, null), {
      sessionMode: "standalone",
      seededSessionMode: null,
      inheritsConversationContext: false,
      taskDelivery: "artifact",
    });
    assert.deepEqual(
      testApi.resolveLaunchBehavior({ name: "A", task: "T" }, { sessionMode: "lineage-only" }),
      {
        sessionMode: "lineage-only",
        seededSessionMode: "lineage-only",
        inheritsConversationContext: false,
        taskDelivery: "artifact",
      },
    );
    assert.deepEqual(
      testApi.resolveLaunchBehavior({ name: "A", task: "T" }, { sessionMode: "fork" }),
      {
        sessionMode: "fork",
        seededSessionMode: "fork",
        inheritsConversationContext: true,
        taskDelivery: "direct",
      },
    );
  });

  it("buildSubagentToolAllowlist preserves requested tools and adds child control tools", () => {
    assert.equal(
      testApi.buildSubagentToolAllowlist("read,bash,web_search"),
      "read,bash,web_search,ask_question",
    );
  });

  it("buildSubagentToolAllowlist returns null without an explicit tool restriction", () => {
    assert.equal(testApi.buildSubagentToolAllowlist(undefined), null);
    assert.equal(testApi.buildSubagentToolAllowlist(""), null);
  });

  it("applySandboxToParts replays model, identity, and default-deny tool restriction", () => {
    withTempDir((d) => {
      const parts: string[] = [];
      testApi.applySandboxToParts(
        parts,
        {
          agent: "worker",
          toolAllowlist: "read,write,safe_bash",
          model: "openrouter/z-ai/glm-5.2",
          thinking: "medium",
          systemPromptMode: "append",
          identity: "You are a worker.",
          spawnable: ["scout"],
          autoExit: true,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: d, name: "worker" },
      );
      const joined = parts.join(" ");
      // Model with thinking suffix.
      assert.ok(joined.includes("--model"), "expected --model");
      assert.ok(joined.includes("openrouter/z-ai/glm-5.2:medium"), "expected model:thinking");
      // Identity written to a file and appended.
      assert.ok(joined.includes("--append-system-prompt"), "expected --append-system-prompt");
      // Default-deny restriction.
      assert.ok(parts.includes("--no-extensions"), "expected --no-extensions");
      const toolsIdx = parts.indexOf("--tools");
      assert.ok(toolsIdx >= 0, "expected --tools");
      // The value is shell-escaped (single-quoted) before joining.
      assert.ok(
        parts[toolsIdx + 1].includes("read,write,safe_bash"),
        "expected the tool allowlist as the --tools value",
      );
    });
  });

  it("applySandboxToParts deduplicates extensions and ignores missing extensions", () => {
    withTempDir((d) => {
      const extension = join(d, "extension.ts");
      writeFileSync(extension, "");
      subagentsModule.registerToolExtension("policy_test_one", extension);
      subagentsModule.registerToolExtension("policy_test_two", extension);
      subagentsModule.registerToolExtension("policy_test_missing", join(d, "missing.ts"));
      const parts: string[] = [];
      testApi.applySandboxToParts(parts, {
        agent: null, toolAllowlist: "policy_test_one,policy_test_two,policy_test_missing,unknown_policy_test",
        model: null, thinking: null, systemPromptMode: null, identity: null,
        spawnable: null, autoExit: false, cwd: null, agentDir: null,
      }, { artifactDir: d, name: "worker" });
      assert.deepEqual(parts, ["--no-extensions", "--tools", shellEscape("policy_test_one,policy_test_two,policy_test_missing,unknown_policy_test"), "-e", shellEscape(extension)]);
    });
  });

  it("applySandboxToParts propagates identity artifact write failure", () => {
    withTempDir((d) => {
      const blocked = join(d, "file");
      writeFileSync(blocked, "not a directory");
      const parts: string[] = [];
      assert.throws(() => testApi.applySandboxToParts(parts, {
        agent: null, toolAllowlist: "read", model: "model", thinking: null,
        systemPromptMode: "replace", identity: "identity", spawnable: null,
        autoExit: false, cwd: null, agentDir: null,
      }, { artifactDir: blocked, name: "worker" }));
      assert.deepEqual(parts, ["--model", shellEscape("model")]);
    });
  });

  it("applySandboxToParts omits restriction flags when the loadout was unrestricted", () => {
    withTempDir((d) => {
      const parts: string[] = [];
      testApi.applySandboxToParts(
        parts,
        {
          agent: null,
          toolAllowlist: null,
          model: null,
          thinking: null,
          systemPromptMode: null,
          identity: null,
          spawnable: null,
          autoExit: false,
          cwd: null,
          agentDir: null,
        },
        { artifactDir: d, name: "fork" },
      );
      assert.deepEqual(parts, []);
    });
  });

  it("buildSubagentEnvParts always sets PI_SUBAGENT=1, including agentless spawns", () => {
    const base = {
      agentDir: null as string | null,
      spawnable: null as string[] | null,
      agent: null as string | null,
      name: "worker-1",
      autoExit: false,
      sessionFile: "/tmp/s.jsonl",
      id: "abc123",
      activityFile: "/tmp/s.act",
    };
    const withAgent = testApi.buildSubagentEnvParts({ ...base, agent: "worker" });
    const agentless = testApi.buildSubagentEnvParts(base);
    for (const parts of [withAgent, agentless]) {
      assert.ok(
        parts.includes("PI_SUBAGENT=1"),
        `PI_SUBAGENT=1 must be present (extension contract); got: ${parts.join(" ")}`,
      );
    }
    assert.ok(
      agentless.every((p) => !p.startsWith("PI_SUBAGENT_AGENT=")),
      "agentless spawns must not set PI_SUBAGENT_AGENT",
    );
  });

  it("buildSubagentEnvParts sets PI_SUBAGENT_AGENT only for named agents and keeps the other identity vars", () => {
    const parts = testApi.buildSubagentEnvParts({
      agentDir: "/cfg",
      spawnable: ["scout", "researcher"],
      agent: "worker",
      name: "worker-1",
      autoExit: true,
      sessionFile: "/tmp/s.jsonl",
      id: "abc123",
      activityFile: "/tmp/s.act",
      surface: '"$REX_BLOCK"',
    });
    assert.ok(parts.includes(`PI_SUBAGENT_AGENT=${shellEscape("worker")}`));
    assert.ok(parts.includes(`PI_CODING_AGENT_DIR=${shellEscape("/cfg")}`));
    assert.ok(parts.includes(`PI_SUBAGENT_ALLOWED=${shellEscape("scout,researcher")}`));
    assert.ok(parts.includes(`PI_SUBAGENT_NAME=${shellEscape("worker-1")}`));
    assert.ok(parts.includes("PI_SUBAGENT_AUTO_EXIT=1"));
    assert.ok(parts.includes(`PI_SUBAGENT_SESSION=${shellEscape("/tmp/s.jsonl")}`));
    assert.ok(parts.includes(`PI_SUBAGENT_ID=${shellEscape("abc123")}`));
    assert.ok(parts.includes(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape("/tmp/s.act")}`));
    assert.ok(parts.includes('PI_SUBAGENT_SURFACE="$REX_BLOCK"'));
  });

  it("buildPiPromptArgs inserts separator for artifact-backed launches with skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: "review,lint", taskDelivery: "artifact", taskArg: "@artifact.md" }),
      ["", "/skill:review", "/skill:lint", "@artifact.md"],
    );
  });

  it("buildPiPromptArgs omits separator for artifact-backed launches without skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: undefined, taskDelivery: "artifact", taskArg: "@artifact.md" }),
      ["@artifact.md"],
    );
  });

  it("buildPiPromptArgs omits separator for direct launches with skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: "review", taskDelivery: "direct", taskArg: "do the task" }),
      ["/skill:review", "do the task"],
    );
  });

  it("lists visible agents from discovery", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "visible-discovery-test-agent",
        [
          "name: visible-discovery-test-agent",
          "description: Visible test agent",
          "model: anthropic/test-visible",
        ].join("\n"),
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.ok(agents.some((agent: any) => agent.name === "visible-discovery-test-agent"));
      assert.match(result.content[0].text, /visible-discovery-test-agent/);
    });
  });

  it("hides disable-model-invocation agents from listings but keeps direct loading", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "hidden-discovery-test-agent",
        [
          "name: hidden-discovery-test-agent",
          "description: Hidden test agent",
          "model: anthropic/test-hidden",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "hidden-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /hidden-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("hidden-discovery-test-agent");
      assert.ok(loaded, "expected hidden agent to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-hidden");
      assert.equal(loaded.body, "You are the hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });

  it("lets a hidden project agent shadow a visible global agent", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir, globalAgentsDir }) => {
      writeAgentFile(
        globalAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Global visible agent",
          "model: anthropic/test-global",
        ].join("\n"),
        "You are the global visible agent.",
      );
      writeAgentFile(
        projectAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Project hidden agent",
          "model: anthropic/test-project",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the project hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "shadowed-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /shadowed-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("shadowed-discovery-test-agent");
      assert.ok(loaded, "expected project override to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-project");
      assert.equal(loaded.body, "You are the project hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });
});
describe("subagent-done.ts", () => {
  describe("shouldMarkUserTookOver", () => {
    it("ignores the initial injected task before the first agent run", () => {
      assert.equal(shouldMarkUserTookOver(false), false);
    });

    it("treats later input as manual takeover", () => {
      assert.equal(shouldMarkUserTookOver(true), true);
    });
  });

  describe("shouldAutoExitOnAgentEnd", () => {
    it("auto-exits after normal completion when there was no takeover", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), true);
    });

    it("auto-exits after normal completion even when the user sent the prompt", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentEnd(true, messages), true);
    });

    it("stays open after Escape aborts the run", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), false);
    });

    it("still exits when the latest turn ended with stopReason=error", () => {
      // Auto-exit subagents must shut down on retry-exhaustion errors so the
      // parent is woken. The error sidecar (written separately) carries the
      // failure detail; staying open would just strand the worker.
      const messages = [{ role: "assistant", stopReason: "error", errorMessage: "529 overloaded" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), true);
    });
  });

  describe("findLatestAssistantError", () => {
    it("returns the error info from a stopReason=error message", () => {
      const messages = [
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", content: [] },
        { role: "assistant", stopReason: "error", errorMessage: "Anthropic 529 Overloaded" },
      ];
      assert.deepEqual(findLatestAssistantError(messages), {
        errorMessage: "Anthropic 529 Overloaded",
        stopReason: "error",
      });
    });

    it("returns null when the latest assistant turn completed normally", () => {
      const messages = [
        { role: "assistant", stopReason: "error", errorMessage: "old failure" },
        { role: "user", content: [] },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
      ];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("returns null when the latest assistant turn was aborted by the user", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(findLatestAssistantError(messages), null);
    });

    it("falls back to a placeholder when stopReason=error has no errorMessage field", () => {
      const messages = [{ role: "assistant", stopReason: "error" }];
      const info = findLatestAssistantError(messages);
      assert.ok(info);
      assert.equal(info!.stopReason, "error");
      assert.match(info!.errorMessage, /stopReason=error/);
    });

    it("returns null when messages is undefined or empty", () => {
      assert.equal(findLatestAssistantError(undefined), null);
      assert.equal(findLatestAssistantError([]), null);
    });
  });

  it("characterizes the production auto-exit guard for enabled, disabled, children and questions", async () => {
    const dir = createTestDir(), file = join(dir, "session.jsonl");
    const saved = { auto: process.env.PI_SUBAGENT_AUTO_EXIT, session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID };
    const key = Symbol.for("pi-subagents/running-children-count"), previousCount = (globalThis as any)[key];
    let children = 0;
    (globalThis as any)[key] = () => children;
    process.env.PI_SUBAGENT_SESSION = file; delete process.env.PI_SUBAGENT_ID;
    try {
      for (const enabled of [false, true]) {
        process.env.PI_SUBAGENT_AUTO_EXIT = enabled ? "1" : "0";
        const events = new Map<string, Function[]>(), mock = createMockExtensionApi();
        mock.api.on = (name: string, fn: Function) => { events.set(name, [...(events.get(name) ?? []), fn]); };
        subagentDoneExtension(mock.api);
        let exits = 0; const ctx = { sessionManager: { getSessionFile: () => file }, ui: { setWidget() {} }, shutdown() { exits++; } };
        const emit = async (name: string, event: any = {}) => { for (const fn of events.get(name) ?? []) await fn(event, ctx); };
        await emit("session_start");
        children = 1; await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }); assert.equal(exits, 0);
        children = 0; await emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] }); assert.equal(exits, 0);
        await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }); assert.equal(exits, enabled ? 1 : 0);
        const tool = mock.registeredTools.find(t => t.name === "ask_question");
        await tool.execute("id", { question: "Question?" }, undefined, undefined, ctx);
        await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }); assert.equal(exits, enabled ? 1 : 0);
        await emit("session_shutdown", { reason: "test" });
      }
    } finally {
      if (previousCount === undefined) delete (globalThis as any)[key]; else (globalThis as any)[key] = previousCount;
      restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.auto); restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // Synthetic replay of a completed audit worker, not a claim to reproduce
  // the historical installation's failure to exit. Exercise registered hooks,
  // not just shouldAutoExitOnAgentEnd's pure predicate.
  it("audit lifecycle: auto-exit survives a queued follow-up and manual return request", async () => {
    const dir = createTestDir(), file = join(dir, "child.jsonl"), activityFile = join(dir, "activity.json");
    const keys = ["PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID", "PI_SUBAGENT_ACTIVITY_FILE", "PI_SUBAGENT_TREE_GRANT"];
    const saved = keys.map(key => process.env[key]);
    const countKey = Symbol.for("pi-subagents/running-children-count"), previousCount = (globalThis as any)[countKey];
    const events = new Map<string, Function[]>(), mock = createMockExtensionApi();
    mock.api.on = (name: string, fn: Function) => events.set(name, [...(events.get(name) ?? []), fn]);
    let exits = 0;
    const ctx = { sessionManager: { getSessionFile: () => file }, ui: { setWidget() {} }, shutdown() { exits++; } };
    const emit = async (name: string, event: any = {}) => { for (const fn of events.get(name) ?? []) await fn(event, ctx); };
    try {
      process.env.PI_SUBAGENT_AUTO_EXIT = "1"; process.env.PI_SUBAGENT_SESSION = file;
      process.env.PI_SUBAGENT_ACTIVITY_FILE = activityFile; process.env.PI_SUBAGENT_ID = "audit";
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      (globalThis as any)[countKey] = () => 0;
      // Avoid starting a native receiver: this test covers event/exit policy,
      // not transport. The recorder still has a real attempt and activity file.
      const eventCtx = { ...ctx, sessionManager: { getSessionFile: () => undefined } };
      subagentDoneExtension(mock.api);
      for (const fn of events.get("session_start") ?? []) await fn({}, eventCtx);
      await emit("input", { source: "extension", text: "Perform a corrected probe" });
      await emit("agent_start");
      await emit("input", { source: "interactive", text: "Return your existing findings now" });
      await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Audit findings" }] }] });
      assert.equal(exits, 1, "normal final answer must request shutdown without another parent prompt");
      const activity = readSubagentActivityFile(activityFile, "audit");
      assert.equal(activity.ok, true);
      if (activity.ok) {
        assert.equal(activity.activity.phase, "done");
        assert.equal(activity.activity.agentActive, false);
      }
    } finally {
      await emit("session_shutdown", { reason: "quit" });
      keys.forEach((key, i) => restoreEnvVar(key, saved[i]));
      if (previousCount === undefined) delete (globalThis as any)[countKey]; else (globalThis as any)[countKey] = previousCount;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("runningChildrenCount", () => {
    const KEY = Symbol.for("pi-subagents/running-children-count");
    function withGlobal(value: unknown, run: () => void) {
      const prev = (globalThis as any)[KEY];
      (globalThis as any)[KEY] = value;
      try {
        run();
      } finally {
        (globalThis as any)[KEY] = prev;
      }
    }

    it("returns 0 when the spawning tools aren't loaded (no global)", () => {
      withGlobal(undefined, () => {
        assert.equal(runningChildrenCount(), 0);
      });
    });

    it("reflects the live child count published by index.ts", () => {
      withGlobal(() => 3, () => {
        assert.equal(runningChildrenCount(), 3);
      });
    });

    it("treats zero/negative/non-number/throwing getters as 0", () => {
      withGlobal(() => 0, () => assert.equal(runningChildrenCount(), 0));
      withGlobal(() => -1, () => assert.equal(runningChildrenCount(), 0));
      withGlobal(() => "two", () => assert.equal(runningChildrenCount(), 0));
      withGlobal(() => { throw new Error("boom"); }, () => assert.equal(runningChildrenCount(), 0));
    });
  });

  describe("ask_question tool", () => {
    function setupSubagentExtension(sessionFile: string) {
      const savedId = process.env.PI_SUBAGENT_ID; delete process.env.PI_SUBAGENT_ID;
      const saved = {
        session: process.env.PI_SUBAGENT_SESSION,
        name: process.env.PI_SUBAGENT_NAME,
        agent: process.env.PI_SUBAGENT_AGENT,
        autoExit: process.env.PI_SUBAGENT_AUTO_EXIT,
      };
      process.env.PI_SUBAGENT_SESSION = sessionFile;
      process.env.PI_SUBAGENT_NAME = "scout-2";
      process.env.PI_SUBAGENT_AGENT = "scout";
      process.env.PI_SUBAGENT_AUTO_EXIT = "1";
      const mock = createMockExtensionApi();
      subagentDoneExtension(mock.api);
      const restore = () => {
        restoreEnvVar("PI_SUBAGENT_SESSION", saved.session);
        restoreEnvVar("PI_SUBAGENT_NAME", saved.name);
        restoreEnvVar("PI_SUBAGENT_AGENT", saved.agent);
        restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.autoExit);
      };
      return { mock, restore: () => { restore(); restoreEnvVar("PI_SUBAGENT_ID", savedId); } };
    }

    it("registers ask_question (and no caller_ping) with a single freeform question param", () => {
      const dir = createTestDir();
      const { mock, restore } = setupSubagentExtension(join(dir, "s.jsonl"));
      try {
        const names = mock.registeredTools.map((t) => t.name);
        assert.ok(names.includes("ask_question"));
        assert.ok(!names.includes("caller_ping"));
        const tool = mock.registeredTools.find((t) => t.name === "ask_question");
        assert.deepEqual(Object.keys(tool.parameters.properties), ["question"]);
        assert.match(tool.description, /orchestrator/i);
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("writes a .ask signal with name/agent/question and does NOT shut the session down", async () => {
      const dir = createTestDir();
      const sessionFile = join(dir, "s.jsonl");
      const { mock, restore } = setupSubagentExtension(sessionFile);
      try {
        const tool = mock.registeredTools.find((t) => t.name === "ask_question");
        let shutdownCalled = false;
        const ctx = { shutdown() { shutdownCalled = true; } } as any;
        const out = await tool.execute("call-1", { question: "Which API base URL?" }, undefined, undefined, ctx);

        assert.equal(shutdownCalled, false, "ask_question must keep the session open");
        assert.match(out.content[0].text, /wait/i);

        const askFile = `${sessionFile}.ask`;
        assert.ok(existsSync(askFile), ".ask signal file should be written");
        const payload = JSON.parse(readFileSync(askFile, "utf-8"));
        assert.equal(payload.question, "Which API base URL?");
        assert.equal(payload.name, "scout-2");
        assert.equal(payload.agent, "scout");
        // No .exit sidecar — the session is not exiting.
        assert.ok(!existsSync(`${sessionFile}.exit`));
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // Regression tests for the mid-run reply race: a reply steered in while the
    // asking run is still open fires `input` but NOT `agent_start`, so the flag
    // must be cleared on `input` or the session parks forever.
    function setupCapturingExtension(sessionFile: string) {
      const savedId = process.env.PI_SUBAGENT_ID; delete process.env.PI_SUBAGENT_ID;
      const handlers = new Map<string, Array<(...args: any[]) => void>>();
      const tools: any[] = [];
      const api = {
        on(event: string, handler: (...args: any[]) => void) {
          if (!handlers.has(event)) handlers.set(event, []);
          handlers.get(event)!.push(handler);
        },
        registerTool(t: any) { tools.push(t); },
        registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
        sendUserMessage() {}, sendMessage() {}, getAllTools() { return []; },
      } as any;
      const saved = {
        session: process.env.PI_SUBAGENT_SESSION,
        name: process.env.PI_SUBAGENT_NAME,
        agent: process.env.PI_SUBAGENT_AGENT,
        autoExit: process.env.PI_SUBAGENT_AUTO_EXIT,
      };
      process.env.PI_SUBAGENT_SESSION = sessionFile;
      process.env.PI_SUBAGENT_NAME = "scout-2";
      process.env.PI_SUBAGENT_AGENT = "scout";
      process.env.PI_SUBAGENT_AUTO_EXIT = "1";
      subagentDoneExtension(api);
      const emit = (event: string, ...args: any[]) =>
        (handlers.get(event) ?? []).forEach((h) => h(...args));
      const restore = () => {
        restoreEnvVar("PI_SUBAGENT_SESSION", saved.session);
        restoreEnvVar("PI_SUBAGENT_NAME", saved.name);
        restoreEnvVar("PI_SUBAGENT_AGENT", saved.agent);
        restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.autoExit);
      };
      const ask = async () => {
        const tool = tools.find((t) => t.name === "ask_question");
        await tool.execute("c1", { question: "v1 or v2?" }, undefined, undefined, { shutdown() {} });
      };
      return { emit, ask, restore: () => { restore(); restoreEnvVar("PI_SUBAGENT_ID", savedId); } };
    }

    it("exits (does not park) when the reply arrives mid-run via input", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask(); // sets awaitingAnswer mid-run
        // Reply arrives MID-RUN as a steer: input fires, no new agent_start.
        emit("input");
        let shutdown = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown = true; } });
        assert.equal(shutdown, true, "reply consumed mid-run → agent_end should exit, not park");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("parks as waiting at agent_end while the reply is still pending (no input yet)", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask();
        // No input yet — the orchestrator has not replied.
        let shutdown = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown = true; } });
        assert.equal(shutdown, false, "pending question with no reply must park, not exit");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("exits when the reply arrives as a new turn (agent_start also clears the flag)", async () => {
      const dir = createTestDir();
      const { emit, ask, restore } = setupCapturingExtension(join(dir, "s.jsonl"));
      try {
        emit("agent_start");
        await ask();
        let shutdown1 = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown1 = true; } });
        assert.equal(shutdown1, false, "parks while waiting");
        // Reply arrives as a fresh turn after the subagent had parked.
        emit("input");
        emit("agent_start");
        let shutdown2 = false;
        emit("agent_end", { messages: [] }, { shutdown() { shutdown2 = true; } });
        assert.equal(shutdown2, true, "after the reply turn, agent_end should exit");
      } finally {
        restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("tmux.ts interpretExitSidecar", () => {
  const { interpretExitSidecar } = __pollForExitTest__;

  it("no longer decodes ping payloads (ask_question keeps the session open instead)", () => {
    // ask_question writes a `.ask` signal, not a `.exit` ping sidecar, so an
    // unknown `type: "ping"` payload now falls through to a clean done.
    assert.deepEqual(
      interpretExitSidecar({ type: "ping", name: "Worker", message: "need help" }),
      { reason: "done", exitCode: 0 },
    );
  });

  it("decodes done payloads", () => {
    assert.deepEqual(interpretExitSidecar({ type: "done" }), {
      reason: "done",
      exitCode: 0,
    });
  });

  it("decodes error payloads and propagates the message with a non-zero exit code", () => {
    assert.deepEqual(
      interpretExitSidecar({
        type: "error",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
        stopReason: "error",
      }),
      {
        reason: "error",
        exitCode: 1,
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
    );
  });

  it("falls back to a placeholder when error payload has no errorMessage", () => {
    const result = interpretExitSidecar({ type: "error" });
    assert.equal(result.reason, "error");
    assert.equal(result.exitCode, 1);
    assert.match(result.errorMessage ?? "", /no errorMessage/);
  });

  it("treats unknown payload shapes as done", () => {
    assert.deepEqual(interpretExitSidecar({}), { reason: "done", exitCode: 0 });
    assert.deepEqual(interpretExitSidecar(null), { reason: "done", exitCode: 0 });
  });
});
describe("commands", () => {
  it("/subagent emits a spawn tool call for a known agent", () => {
    const { api, registeredCommands, sentUserMessages } = createMockExtensionApi();

    (subagentsModule as any).default(api);

    const subagent = registeredCommands.find((command) => command.name === "subagent");
    assert.ok(subagent, "expected /subagent to be registered");

    subagent.handler("scout map the auth code", {
      ui: { notify() {} },
    });

    assert.equal(sentUserMessages.length, 1);
    assert.match(sentUserMessages[0], /agent: "scout"/);
    assert.match(sentUserMessages[0], /map the auth code/);
  });

  it("does not register the removed /iterate or /plan commands", () => {
    const { api, registeredCommands } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    assert.equal(registeredCommands.find((c) => c.name === "iterate"), undefined);
    assert.equal(registeredCommands.find((c) => c.name === "plan"), undefined);
  });
});

describe("uncertain widget dismissal", () => {
  async function withWidget(check: (f: any) => Promise<void>) {
    const dir = realpathSync(createTestDir()), mock = createMockExtensionApi(), handlers = new Map<string, Function[]>();
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const notices: any[] = [], updates: any[] = [];
    let widget: any;
    const ctx: any = { hasUI: true, sessionManager: { getSessionId: () => "widget-parent", getSessionFile: () => join(dir, "parent.jsonl") }, ui: {
      notify(text: string, level: string) { notices.push({ text, level }); },
      setWidget(key: string, value: any) { assert.equal(key, "subagent-status"); widget = value; updates.push(value); },
    } };
    mock.api.on = (name: string, fn: Function) => handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    const emit = async (name: string) => { for (const fn of handlers.get(name) ?? []) await fn({}, ctx); };
    const own: any[] = [];
    try {
      assert.equal(map.size, 0, "fixture must not hide unrelated running work");
      subagentsModule.default(mock.api); await emit("session_start");
      const command = mock.registeredCommands.find(c => c.name === "subagents");
      assert.ok(command, "expected display-only /subagents command");
      const add = (name: string, overrides: any = {}) => {
        const r = { id: `widget-${own.length}`, name, parentSessionId: "widget-parent", surface: "fixture-pane", sessionFile: join(dir, `child-${own.length}.jsonl`), task: "fixture", startTime: Date.now(), trackingState: "retained-uncertain", retainedReason: "watcher-failed", abortController: new AbortController(), statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }), ...overrides };
        own.push(r); map.set(r.id, r); return r;
      };
      const render = () => widget === undefined ? [] : widget({}, {}).render(200);
      await check({ add, map, ctx, notices, updates, mock, render, widget: () => widget,
        invoke: (args: string, context = ctx) => command.handler(args, context),
        lines: () => (subagentsModule.__test__ as any).renderSubagentWidgetLines([...map.values()], 200),
      });
    } finally {
      for (const r of own) map.delete(r.id);
      await emit("session_shutdown"); rmSync(dir, { recursive: true, force: true });
    }
  }

  it("dismissing the last row clears the actual widget but retains status, ownership and control guards", async () => {
    await withWidget(async f => {
      const r = f.add("worker-name");
      const file = `${r.sessionFile}.ownership`; writeFileSync(file, '{"active":true,"claims":["fixture"]}');
      r.workspaceClaim = { directory: file, attempt: "claim-fixture" }; r.delegationReservation = { attempt: "reservation-fixture" };
      const before = JSON.stringify(r), count = (globalThis as any)[Symbol.for("pi-subagents/running-children-count")]();
      await f.invoke("show dismissed"); assert.ok(f.render().join("\n").includes("worker-name"));
      await f.invoke("dismiss worker-name");
      assert.equal(f.widget(), undefined); assert.deepEqual(f.lines(), []); assert.equal(f.updates.at(-1), undefined);
      assert.equal(f.map.get(r.id), r); assert.equal(JSON.stringify(r), before); assert.equal(r.abortController.signal.aborted, false);
      assert.equal(readFileSync(file, "utf8"), '{"active":true,"claims":["fixture"]}');
      assert.equal((globalThis as any)[Symbol.for("pi-subagents/running-children-count")](), count);
      const status = f.mock.registeredTools.find((t: any) => t.name === "subagent_status");
      const result = await status.execute("inspect", { name: r.name }, undefined, undefined, f.ctx);
      assert.equal(result.details.records[0].trackingState, "retained-uncertain"); assert.equal(result.details.records[0].processState, "unknown");
      const message = f.mock.registeredTools.find((t: any) => t.name === "subagent_message");
      await assert.rejects(message.execute("steer", { name: r.name, message: "must not deliver" }, undefined, undefined, f.ctx), /reconcile/);
      assert.deepEqual(f.mock.sentUserMessages, []); assert.deepEqual(f.mock.sentMessages, []);
    });
  });

  it("shows a compact dismissed count while another row is visible and restores dismissed rows", async () => {
    await withWidget(async f => {
      f.add("lost-worker"); f.add("active-worker", { trackingState: undefined });
      await f.invoke("dismiss lost-worker");
      assert.doesNotMatch(f.render().join("\n"), /lost-worker/); assert.match(f.render().join("\n"), /active-worker/);
      assert.match(f.render().join("\n"), /1 active · 0 uncertain · 1 dismissed unresolved/);
      await f.invoke("show dismissed");
      assert.match(f.render().join("\n"), /lost-worker/); assert.match(f.render().join("\n"), /1 active · 1 uncertain/);
      assert.doesNotMatch(f.render().join("\n"), /dismissed unresolved/);
    });
  });

  it("bulk dismissal affects only this parent's uncertain attempts and never hides an active child", async () => {
    await withWidget(async f => {
      const a = f.add("same-name"), b = f.add("second"), active = f.add("active", { trackingState: undefined });
      const foreign = f.add("same-name", { parentSessionId: "other-parent" });
      await f.invoke("dismiss --all");
      assert.doesNotMatch(f.lines().join("\n"), /second/); assert.match(f.lines().join("\n"), /active/);
      assert.match(f.lines().join("\n"), /same-name/); assert.match(f.lines().join("\n"), /2 dismissed unresolved/);
      for (const r of [a, b, active, foreign]) assert.equal(f.map.get(r.id), r);
      await f.invoke("dismiss same-name"); // Repeating a dismissal is harmless; foreign is not a second match.
      assert.match(f.lines().join("\n"), /same-name/);
    });
  });

  it("rejects active, unknown, ambiguous and malformed requests without changing visibility", async () => {
    await withWidget(async f => {
      f.add("active", { trackingState: undefined }); f.add("duplicate"); f.add("duplicate");
      const before = f.lines();
      for (const args of ["dismiss active", "dismiss unknown", "dismiss duplicate", "dismiss", "drop --all", "show anything"]) {
        const n = f.notices.length; await f.invoke(args);
        assert.equal(f.notices.length, n + 1); assert.match(f.notices.at(-1).level, /warning|error/);
        assert.deepEqual(f.lines(), before);
      }
    });
  });

  it("a replacement attempt with the same ID and name is visible even if the old object was dismissed", async () => {
    await withWidget(async f => {
      const old = f.add("reused-name"); await f.invoke("dismiss reused-name"); assert.equal(f.widget(), undefined);
      const replacement = f.add(old.name, { id: old.id });
      assert.ok(f.lines().join("\n").includes(replacement.name)); assert.doesNotMatch(f.lines().join("\n"), /dismissed unresolved/);
      // Even an accidentally restored active state on the same object cannot be hidden.
      await f.invoke("dismiss reused-name"); replacement.trackingState = undefined;
      assert.match(f.lines().join("\n"), /reused-name/); assert.match(f.lines().join("\n"), /1 active/);
    });
  });

  it("supports exact names containing spaces and escaping a name that matches the bulk flag", async () => {
    await withWidget(async f => {
      f.add("worker with spaces"); f.add("--all"); f.add("keep-visible");
      await f.invoke("dismiss worker with spaces"); await f.invoke("dismiss -- --all");
      assert.doesNotMatch(f.lines().join("\n"), /worker with spaces|\? --all /); assert.match(f.lines().join("\n"), /keep-visible/);
      assert.match(f.lines().join("\n"), /2 dismissed unresolved/);
    });
  });

  it("requires a UI and an exact parent session identity before changing visibility", async () => {
    await withWidget(async f => {
      f.add("worker"); const before = f.lines();
      await assert.rejects(f.invoke("dismiss --all", { ...f.ctx, hasUI: false }), /UI|interactive/i);
      await f.invoke("dismiss --all", { ...f.ctx, sessionManager: { getSessionId: () => undefined } });
      assert.match(f.notices.at(-1).level, /error|warning/); assert.deepEqual(f.lines(), before);
    });
  });

  it("does not register display controls inside a child", () => {
    const saved = process.env.PI_SUBAGENT;
    try {
      process.env.PI_SUBAGENT = "1"; const mock = createMockExtensionApi(); subagentsModule.default(mock.api);
      assert.equal(mock.registeredCommands.some(c => c.name === "subagents"), false);
    } finally { restoreEnvVar("PI_SUBAGENT", saved); }
  });
});

describe("tool registration", () => {
  it("always resumes subagents as autonomous (auto-exit, non-interactive tracking)", () => {
    const testApi = (subagentsModule as any).__test__;

    assert.deepEqual(testApi.resolveResumeLaunchBehavior(), {
      autoExit: true,
      interactive: false,
    });
  });


  it("rejects a top-level spawn with no agent and no fork", async () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const result = await subagentTool.execute("call-1", { name: "x", task: "do it" });
    assert.equal(result.details?.error, "agent required");
    assert.match(result.content[0].text, /specify which agent/i);
  });

  it("rejects a top-level spawn naming an unknown agent", async () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const result = await subagentTool.execute("call-1", {
      name: "x",
      task: "do it",
      agent: "wizard",
    });
    assert.equal(result.details?.error, "unknown agent");
    assert.match(result.content[0].text, /not a known agent/i);
  });

  it("exposes agent+task required and optional name/model/cwd/outputSchema/workspace", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const props = subagentTool.parameters.properties;
    assert.deepEqual(
      Object.keys(props).sort(),
      ["agent", "cwd", "model", "name", "outputSchema", "task", "workspace"],
      "only the supported delegation parameters should remain",
    );
    assert.deepEqual(
      [...(subagentTool.parameters.required ?? [])].sort(),
      ["agent", "task"],
      "agent and task must be required",
    );
    assert.equal(props.outputSchema.type, "string", "outputSchema must be JSON text, not an object or boolean shorthand");
    assert.ok(!subagentTool.parameters.required.includes("outputSchema"), "outputSchema must remain optional");
    assert.ok(!subagentTool.parameters.required.includes("workspace"), "workspace must remain optional");
    // `name` is now optional and purely cosmetic.
    assert.match(props.name.description, /cosmetic/i);
    // The removed override knobs must be gone.
    for (const gone of ["tools", "skills", "systemPrompt", "fork", "interactive", "resumeSessionId"]) {
      assert.equal(props[gone], undefined, `expected ${gone} param to be removed`);
    }
  });

  it("renders partial subagent tool-call args without throwing", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const theme = {
      fg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
    const rendered = subagentTool.renderCall({}, theme);
    const output = rendered.render(80).join("\n");

    assert.match(output, /\(unnamed\)/);
  });

  it("registers subagent_message with name + message both required (name-only addressing)", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const messageTool = registeredTools.find((tool) => tool.name === "subagent_message");
    assert.ok(messageTool, "expected subagent_message tool to be registered");

    const props = messageTool.parameters.properties;
    assert.deepEqual(
      Object.keys(props).sort(),
      ["delivery", "message", "name", "questionId"],
      "delivery and questionId are optional; sessionId remains absent",
    );
    assert.equal(props.message.type, "string");
    assert.equal(props.name.type, "string");
    assert.deepEqual(
      messageTool.parameters.required?.slice().sort(),
      ["message", "name"],
      "name and message should both be required",
    );
    assert.equal(props.sessionId, undefined, "sessionId should be removed");
    assert.equal(props.autoExit, undefined, "autoExit knob should be removed");
  });

  it("no longer registers subagent_interrupt or subagent_resume", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const names = registeredTools.map((tool) => tool.name);
    assert.equal(names.includes("subagent_interrupt"), false);
    assert.equal(names.includes("subagent_resume"), false);
  });
});

describe("subagent activity snapshots", () => {
  function validActivity(overrides: Record<string, unknown> = {}) {
    return {
      version: 1,
      runningChildId: "child-1",
      createdAt: 1_000,
      updatedAt: 1_000,
      sequence: 1,
      latestEvent: "session_start",
      phase: "starting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      ...overrides,
    };
  }

  it("writes and validates activity files by running child id", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-1");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.toolExecutionStart("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-1");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "active");
      assert.equal(read.activity.activeScope, "tool");
      assert.equal(read.activity.toolName, "bash");

      assert.deepEqual(readSubagentActivityFile(activityFile, "other-child"), {
        ok: false,
        reason: "wrong-id",
      });
    });
  });

  it("records waiting and final done states", () => {
    withTempDir((dir) => {
      let currentNow = 2_000;
      const activityFile = getSubagentActivityFile(dir, "child-2");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-2",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      currentNow = 3_000;
      recorder.agentEndWaiting();
      let read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "waiting");
      assert.equal(read.activity.waitingSince, 3_000);

      currentNow = 4_000;
      recorder.agentEndDone();
      read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "done");
      assert.equal(read.activity.agentActive, false);
    });
  });

  it("rejects malformed activity fields used by classification and rendering", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const cases = [
        { activeSince: "bad" },
        { waitingSince: "bad" },
        { activeScope: "database" },
        { latestEvent: "unknown" },
        { runningChildId: 42 },
        { toolActive: "yes" },
        { toolName: "bad\nname" },
      ];

      for (const [index, overrides] of cases.entries()) {
        const activityFile = getSubagentActivityFile(dir, `child-${index}`);
        const activity = validActivity({ runningChildId: `child-${index}`, ...overrides });
        writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

        const read = readSubagentActivityFile(activityFile, `child-${index}`);
        assert.equal(read.ok, false);
        assert.equal((read as { ok: false; reason: string }).reason, "invalid");
      }
    });
  });

  it("does not let tool_result resurrect finished tool activity", () => {
    withTempDir((dir) => {
      let currentNow = 1_000;
      const activityFile = getSubagentActivityFile(dir, "child-3");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-3",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      recorder.agentStart();
      recorder.turnStart(1);
      currentNow = 2_000;
      recorder.toolExecutionStart("tool-1", "bash");
      currentNow = 3_000;
      recorder.toolExecutionEnd("tool-1", "bash");
      currentNow = 4_000;
      recorder.toolResult("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-3");
      assert.ok(read.ok);
      assert.equal(read.activity.toolActive, false);
      assert.equal(read.activity.activeScope, "turn");
    });
  });

  it("does not mark reload shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-4");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-4",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.sessionShutdown("reload");

      const read = readSubagentActivityFile(activityFile, "child-4");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "starting");
      assert.equal(read.activity.latestEvent, "session_start");
    });
  });

  it("cancels pending throttled writes on reload shutdown", async () => {
    const dir = createTestDir();
    try {
      await new Promise<void>((resolve) => {
        let currentNow = 1_000;
        const activityFile = getSubagentActivityFile(dir, "child-5");
        const recorder = createSubagentActivityRecorder({
          runningChildId: "child-5",
          activityFile,
          now: () => currentNow,
        });

        recorder.sessionStart();
        currentNow = 1_100;
        recorder.messageUpdate("delta");
        recorder.sessionShutdown("reload");

        setTimeout(() => {
          const read = readSubagentActivityFile(activityFile, "child-5");
          assert.ok(read.ok);
          assert.equal(read.activity.phase, "starting");
          assert.equal(read.activity.latestEvent, "session_start");
          resolve();
        }, 650);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("live subagent runtime factory", () => {
  const record = (id: string, name: string) => ({
    id, name, task: "", surface: `pane-${id}`, startTime: 0, sessionFile: "session",
    interactive: false, statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
  });

  it("isolates instances and preserves map and reservation lifecycle semantics", () => {
    const deps = { send: () => {}, backendLabel: () => "test" };
    const a = createLiveSubagentRuntime(deps);
    const b = createLiveSubagentRuntime(deps);
    const first = record("1", "worker");
    const replacement = record("1", "scout");
    a.register(first);
    assert.equal(a.runningSubagents.get("1"), first);
    a.register(replacement);
    assert.equal(a.runningSubagents.size, 1);
    assert.equal(a.runningSubagents.get("1"), replacement);
    assert.equal(b.runningSubagents.size, 0);
    a.reserveName("worker");
    assert.equal(a.uniqueRunningName("worker", new Set(["worker-2"])), "worker-3");
    assert.equal(b.uniqueRunningName("worker"), "worker");
    a.clearRunning();
    assert.equal(a.runningSubagents.size, 0);
    assert.equal(a.reservedNames.has("worker"), true);
    assert.equal(a.releaseName("worker"), true);
    assert.equal(a.releaseName("worker"), false);
    assert.equal(a.uniqueRunningName("worker"), "worker");
    a.register(first);
    assert.equal(a.remove("1"), true);
    assert.equal(a.remove("1"), false);
    assert.equal(a.runningSubagents.size, 0);
  });

  it("retains uncertain attempts while active attempts remain controllable", () => {
    const sent: string[] = [];
    const runtime = createLiveSubagentRuntime({ send: (_surface, text) => sent.push(text), backendLabel: () => "test" });
    const old: any = { ...record("old", "old"), parentSessionId: "p" };
    const active: any = { ...record("new", "new"), parentSessionId: "q" };
    runtime.register(old); runtime.retainAll(); runtime.register(active);
    assert.throws(() => runtime.steerSubagent(old, "no"), /reconcile/);
    assert.deepEqual(runtime.steerSubagent(active, "yes"), { ok: true });
    assert.deepEqual(sent, ["yes"]);
    const own = runtime.inspect("p", "old") as any;
    assert.equal(own.records[0].trackingState, "retained-uncertain");
    assert.equal(own.records[0].processState, "unknown");
    assert.equal(runtime.inspect("q", "old").trackingState, "not-tracked");
  });

  it("retains name resolution and steering semantics with injected and override sends", () => {
    const sent: string[][] = [];
    const runtime = createLiveSubagentRuntime({
      send: (surface, text) => sent.push([surface, text]),
      backendLabel: () => "testmux",
    });
    const first = record("1", "worker");
    runtime.register(first);
    assert.deepEqual(runtime.resolveRunningByName(" worker "), { running: first });
    assert.deepEqual(runtime.resolveRunningByName(" "), { error: "Provide the exact display name of a running subagent." });
    assert.deepEqual(runtime.resolveRunningByName("missing"), { error: 'No running subagent named "missing". Currently running: worker.' });
    runtime.register(record("2", "worker"));
    assert.deepEqual(runtime.resolveRunningByName("worker"), { error: 'Ambiguous subagent name "worker". Matches: worker [1], worker [2]' });
    assert.deepEqual(runtime.steerSubagent(first, " one \n  two "), { ok: true });
    assert.deepEqual(sent, [["pane-1", "one two"]]);
    assert.deepEqual(runtime.steerSubagent(first, "x", () => { throw new Error("broken"); }),
      { error: 'Failed to deliver message to subagent "worker" via testmux: broken' });
    runtime.clearRunning();
    assert.deepEqual(runtime.resolveRunningByName("missing"), { error: 'No running subagent named "missing". No subagents are currently running.' });
  });
});

describe("subagent interruption", () => {
  function makeRunning(overrides: Record<string, unknown> = {}) {
    return {
      id: "a1",
      name: "Worker",
      task: "",
      surface: "pane-1",
      startTime: 0,
      sessionFile: "worker.jsonl",
      interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
      ...overrides,
    };
  }

  it("registers subagent_message and not the old interrupt/resume tools", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);
    const names = registeredTools.map((tool) => tool.name);
    assert.equal(names.includes("subagent_message"), true);
    assert.equal(names.includes("subagent_interrupt"), false);
    assert.equal(names.includes("subagent_resume"), false);
  });

  it("resolves a running subagent by exact name and reports ambiguity", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ id: "a1", name: "Worker", surface: "a1", sessionFile: "a1.jsonl" }));
      runningMap.set("b2", makeRunning({ id: "b2", name: "Worker", surface: "b2", sessionFile: "b2.jsonl" }));
      runningMap.set("c3", makeRunning({ id: "c3", name: "Scout", surface: "c3", sessionFile: "c3.jsonl" }));

      const byName = testApi.resolveRunningByName("Scout");
      assert.equal(byName.running.id, "c3");

      const ambiguous = testApi.resolveRunningByName("Worker");
      assert.match(ambiguous.error, /Ambiguous subagent name/);

      const missing = testApi.resolveRunningByName("Ghost");
      assert.match(missing.error, /No running subagent named "Ghost"/);
    } finally {
      runningMap.clear();
    }
  });

  it("uniqueRunningName suffixes defaulted names that collide with running subagents", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      // No collision: base name is returned untouched.
      assert.equal(testApi.uniqueRunningName("worker"), "worker");

      runningMap.set("a1", makeRunning({ id: "a1", name: "worker", surface: "a1" }));
      assert.equal(testApi.uniqueRunningName("worker"), "worker-2");

      runningMap.set("b2", makeRunning({ id: "b2", name: "worker-2", surface: "b2" }));
      assert.equal(testApi.uniqueRunningName("worker"), "worker-3");

      // A distinct base is unaffected by the worker collisions.
      assert.equal(testApi.uniqueRunningName("scout"), "scout");
    } finally {
      runningMap.clear();
    }
  });

  it("uniqueRunningName also avoids names already taken in the persistent registry", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    const reserved = testApi.reservedNames as Set<string>;
    runningMap.clear();
    reserved.clear();

    try {
      // A finished subagent's name lives in the registry even though nothing is
      // running — a fresh default must skip it so names stay unique session-wide.
      const registryNames = new Set(["worker", "worker-2"]);
      assert.equal(testApi.uniqueRunningName("worker", registryNames), "worker-3");
      // A name not in the registry (or running/reserved) is unaffected.
      assert.equal(testApi.uniqueRunningName("scout", registryNames), "scout");
      // An empty registry behaves like before.
      assert.equal(testApi.uniqueRunningName("worker", new Set()), "worker");
    } finally {
      runningMap.clear();
      reserved.clear();
    }
  });

  it("uniqueRunningName also avoids names reserved by in-flight parallel spawns", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    const reserved = testApi.reservedNames as Set<string>;
    runningMap.clear();
    reserved.clear();

    try {
      // Simulate the first parallel spawn reserving its default name before it
      // has registered in runningSubagents.
      reserved.add(testApi.uniqueRunningName("scout")); // "scout"
      // The second spawn, running concurrently, must not reuse it.
      assert.equal(testApi.uniqueRunningName("scout"), "scout-2");
      reserved.add("scout-2");
      assert.equal(testApi.uniqueRunningName("scout"), "scout-3");
    } finally {
      runningMap.clear();
      reserved.clear();
    }
  });

  it("steers a running subagent by typing into its pane (newlines flattened)", () => {
    const testApi = (subagentsModule as any).__test__;
    let sentSurface = "";
    let sentText = "";
    const running = makeRunning();

    const result = testApi.steerSubagent(running, "do this\nthen that", (surface: string, text: string) => {
      sentSurface = surface;
      sentText = text;
    });

    assert.deepEqual(result, { ok: true });
    assert.equal(sentSurface, "pane-1");
    assert.equal(sentText, "do this then that");
  });

  it("returns an explicit error when steering delivery fails", () => {
    const testApi = (subagentsModule as any).__test__;
    const running = makeRunning();

    const result = testApi.steerSubagent(running, "hi", () => {
      throw new Error("mux write failed");
    });

    assert.match(result.error, /Failed to deliver message/);
  });

  it("delivers a steer message and forces local status waiting", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let sentSurface = "";
    let sentText = "";
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ cli: "claude", statusState: activeState }));

      const result = withMockedNow(20_000, () =>
        testApi.handleSubagentSteer({ name: "Worker", message: "keep going" }, (surface: string, text: string) => {
          sentSurface = surface;
          sentText = text;
        }),
      );

      assert.equal(sentSurface, "pane-1");
      assert.equal(sentText, "keep going");
      assert.match(result.content[0].text, /Terminal input injected.*receipt unconfirmed/);
      assert.deepEqual(result.details, { id: "a1", name: "Worker", status: "steered" });
      const snapshot = classifyStatus(runningMap.get("a1").statusState, 20_000);
      assert.equal(snapshot.kind, "waiting");
      assert.equal(runningMap.has("a1"), true);
    } finally {
      runningMap.clear();
    }
  });

  it("requires a message when steering", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();
    try {
      runningMap.set("a1", makeRunning());
      const result = testApi.handleSubagentSteer({ name: "Worker", message: "  " }, () => {});
      assert.match(result.content[0].text, /`message` is required/);
    } finally {
      runningMap.clear();
    }
  });

  it("leaves status unchanged when steering delivery fails in the tool path", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ cli: "claude", statusState: activeState }));

      const result = withMockedNow(20_000, () =>
        testApi.handleSubagentSteer({ name: "Worker", message: "go" }, () => {
          throw new Error("mux write failed");
        }),
      );

      assert.match(result.content[0].text, /Failed to deliver message/);
      assert.equal(classifyStatus(runningMap.get("a1").statusState, 20_000).kind, "active");
    } finally {
      runningMap.clear();
    }
  });

  it("formats exit code 130 as an ordinary failure", () => {
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 130,
        elapsed: 61,
        summary: "Sub-agent exited with code 130",
        sessionFile: "/tmp/subagent.jsonl",
        sessionId: "019f-abc",
      },
      "Worker",
    );

    assert.match(presentation, /failed \(exit code 130\)/);
    assert.doesNotMatch(presentation, /interrupted/);
    // Follow-ups reference the name (not the session id).
    assert.match(presentation, /subagent_message\(\{ name: "Worker"/);
    assert.doesNotMatch(presentation, /Session id:/);
  });

  it("renders a clear provider/agent error when errorMessage is set", () => {
    // Previously, an overload retry-exhaustion produced exitCode 0 with a
    // stale summary — the orchestrator thought the subagent finished
    // quickly. With the error sidecar plumbed through, the presentation
    // must call out the failure, include the underlying error, and tell the
    // orchestrator how to recover.
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 1,
        elapsed: 14,
        summary: "ignored when errorMessage is present",
        sessionFile: "/tmp/subagent.jsonl",
        sessionId: "019f-xyz",
        errorMessage: "Anthropic 529 Overloaded after 3 retries",
      },
      "Worker",
    );

    assert.match(presentation, /Sub-agent "Worker" failed/);
    assert.match(presentation, /provider\/agent error — auto-retry exhausted/);
    assert.match(presentation, /Error: Anthropic 529 Overloaded after 3 retries/);
    assert.match(presentation, /subagent_message\(\{ name: "Worker"/);
    assert.doesNotMatch(presentation, /Session id:/);
    assert.doesNotMatch(presentation, /ignored when errorMessage is present/);
  });
});

describe("subagent status renderer", () => {
  function createTheme() {
    return {
      fg(_color: string, text: string) {
        return text;
      },
      bg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
  }

  it("renders only capped lines plus overflow", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const visibleLines = [
      "Worker running 5m, active (bash 2m).",
      "Scout running 3m, waiting 1m.",
      "Reviewer running 2m, active (streaming 30s).",
      "Planner running 4m, waiting 2m.",
    ];
    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: {
          lines: visibleLines,
          overflow: 2,
        },
      },
      { expanded: true },
      createTheme(),
    );
    const output = rendered.render(80).join("\n");

    assert.match(output, /Subagent status/);
    for (const line of visibleLines) {
      assert.match(output, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.match(output, /\+2 more running\./);
  });

  it("stays within narrow widths", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: { lines: ["Worker running 5m, active (bash 2m)."], overflow: 0 },
      },
      { expanded: true },
      createTheme(),
    );

    for (const width of [4, 5, 6]) {
      for (const line of rendered.render(width)) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("subagent startup delay", () => {
  it("defaults to 500ms when no env var is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });

  it("uses PI_SUBAGENT_SHELL_READY_DELAY_MS when it is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "2500";
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 2500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });
});
describe("subagents widget rendering", () => {
  it("keeps every rendered line within a very narrow width", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const originalNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime: 1_000_000 - 13_000,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 13_000 }),
        },
        {
          id: "a2",
          name: "B",
          task: "",
          surface: "s2",
          startTime: 1_000_000 - 21_000,
          sessionFile: "sess2",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 21_000 }),
        },
        {
          id: "a3",
          name: "C",
          task: "",
          surface: "s3",
          startTime: 1_000_000 - 27_000,
          sessionFile: "sess3",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 27_000 }),
        },
      ], 16);

      assert.deepEqual(
        lines.map((line: string) => visibleWidth(line)),
        [16, 16, 16, 16, 16],
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it("truncates the right-hand status instead of overflowing when it alone is too wide", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.borderLine, "function");

    const line = testApi.borderLine(" A ", " 999 msgs (999.9KB) ", 16);
    assert.equal(visibleWidth(line), 16);
  });

  it("handles ultra-narrow widths without exceeding the width contract", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const widths = [0, 1, 2];
    for (const width of widths) {
      const startTime = Date.now() - 5_000;
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
        },
      ], width);

      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("subagent display helpers", () => {
  const testApi = (subagentsModule as any).__test__;

  describe("formatTokens", () => {
    it("renders raw counts below 1k, 1 decimal below 10k, rounded k above", () => {
      assert.equal(testApi.formatTokens(850), "850");
      assert.equal(testApi.formatTokens(3200), "3.2k");
      assert.equal(testApi.formatTokens(45000), "45k");
    });
  });

  describe("contextWindowFor", () => {
    it("maps known model families and returns undefined otherwise", () => {
      assert.equal(testApi.contextWindowFor("claude-sonnet-4-6"), 200_000);
      assert.equal(testApi.contextWindowFor("gemini-2.5-pro"), 1_000_000);
      assert.equal(testApi.contextWindowFor("some-unknown-model"), undefined);
      assert.equal(testApi.contextWindowFor(null), undefined);
    });
  });

  describe("formatContextUsage", () => {
    it("shows a percent gauge when the window is known", () => {
      assert.equal(testApi.formatContextUsage(36_000, 200_000), "18.0%/200k");
      assert.equal(testApi.formatContextUsage(500_000, 1_000_000), "50.0%/1.0M");
    });

    it("falls back to a window-less ctx label when unknown", () => {
      assert.equal(testApi.formatContextUsage(37_000, undefined), "37k ctx");
    });
  });

  describe("formatUsageSegments", () => {
    it("emits arrow/cache/cost segments, skipping zero fields", () => {
      const segs = testApi.formatUsageSegments({
        model: "claude-sonnet-4-6",
        toolCount: 3,
        inputTokens: 3200,
        outputTokens: 890,
        cacheReadTokens: 45000,
        cacheWriteTokens: 0,
        contextTokens: 7000,
        cost: 0.042,
      });
      assert.deepEqual(segs, ["↑3.2k", "↓890", "R45k", "$0.042"]);
    });

    it("returns an empty list when there is no usage", () => {
      assert.deepEqual(
        testApi.formatUsageSegments({
          model: null,
          toolCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          contextTokens: 0,
          cost: 0,
        }),
        [],
      );
    });
  });

  describe("widgetIcon", () => {
    it("maps active/running to a glyph and waiting/starting to another", () => {
      const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
      assert.equal(strip(testApi.widgetIcon("active")), "⟳");
      assert.equal(strip(testApi.widgetIcon("running")), "⟳");
      assert.equal(strip(testApi.widgetIcon("stalled")), "⟳");
      assert.equal(strip(testApi.widgetIcon("waiting")), "○");
      assert.equal(strip(testApi.widgetIcon("starting")), "○");
    });
  });
});

describe("tmux.ts", () => {
  describe("shellEscape", () => {
    it("wraps in single quotes", () => {
      assert.equal(shellEscape("hello"), "'hello'");
    });

    it("escapes single quotes", () => {
      assert.equal(shellEscape("it's"), "'it'\\''s'");
    });

    it("handles empty string", () => {
      assert.equal(shellEscape(""), "''");
    });

    it("handles special characters", () => {
      const input = 'echo "hello $world" && rm -rf /';
      const escaped = shellEscape(input);
      assert.ok(escaped.startsWith("'"));
      assert.ok(escaped.endsWith("'"));
      // Inside single quotes, everything is literal
      assert.ok(escaped.includes("$world"));
    });
  });
});

describe("compaction-watch.ts", () => {
  const markerLine = `${COMPACTION_MARK},"id":"x"}\n`;

  it("counts markers appended incrementally, scanning only new bytes", () => {
    withTempDir((dir) => {
      const file = join(dir, "session.jsonl");
      const watcher = createCompactionWatcher();
      assert.equal(watcher.observe("a", file), null);

      writeFileSync(file, `{"type":"session","id":"1"}\n`);
      assert.equal(watcher.observe("a", file)?.count, 0);

      writeFileSync(file, `{"type":"session","id":"1"}\n${markerLine}`);
      assert.equal(watcher.observe("a", file)?.count, 1);

      writeFileSync(
        file,
        `{"type":"session","id":"1"}\n${markerLine}{"type":"message"}\n${markerLine}`,
      );
      const obs = watcher.observe("a", file);
      assert.equal(obs?.count, 2);
      assert.equal(obs?.event, null);
    });
  });

  it("finds a marker split across two reads exactly once", () => {
    withTempDir((dir) => {
      const file = join(dir, "session.jsonl");
      const watcher = createCompactionWatcher();
      const full = `{"type":"session"}\n${markerLine}`;
      // Append one byte at a time so the marker straddles read boundaries.
      for (let i = 0; i < full.length; i += 1) {
        writeFileSync(file, full.slice(0, i + 1));
        watcher.observe("b", file);
      }
      const obs = watcher.observe("b", file);
      assert.equal(obs?.count, 1);
      assert.equal(obs?.event, null);
    });
  });

  it("emits warn once at warnAt and ceiling once at ceilingAt", () => {
    withTempDir((dir) => {
      const file = join(dir, "session.jsonl");
      const watcher = createCompactionWatcher({ enabled: true, warnAt: 2, ceilingAt: 4 });
      writeFileSync(file, markerLine);
      assert.equal(watcher.observe("c", file)?.event, null);

      writeFileSync(file, `${markerLine}${markerLine}`);
      assert.equal(watcher.observe("c", file)?.event, "warn");

      writeFileSync(file, `${markerLine}${markerLine}${markerLine}`);
      assert.equal(watcher.observe("c", file)?.event, null);

      writeFileSync(file, `${markerLine.repeat(4)}`);
      assert.equal(watcher.observe("c", file)?.event, "ceiling");

      // No re-fires past the ceiling.
      writeFileSync(file, `${markerLine.repeat(8)}`);
      assert.equal(watcher.observe("c", file)?.event, null);
      assert.equal(watcher.observe("c", file)?.count, 8);
    });
  });

  it("re-arms the warn checkpoint every additional warnAt compactions", () => {
    withTempDir((dir) => {
      const file = join(dir, "session.jsonl");
      const watcher = createCompactionWatcher({ enabled: true, warnAt: 2, ceilingAt: 100 });
      for (const [n, expected] of [
        [1, null],
        [2, "warn"],
        [3, null],
        [4, "warn"],
        [5, null],
        [6, "warn"],
      ] as const) {
        writeFileSync(file, markerLine.repeat(n));
        const obs = watcher.observe("r", file);
        assert.equal(obs?.count, n);
        assert.equal(obs?.event, expected, `count ${n} -> ${expected}`);
      }
    });
  });

  it("emits no events when disabled", () => {
    withTempDir((dir) => {
      const file = join(dir, "session.jsonl");
      const watcher = createCompactionWatcher({ enabled: false, warnAt: 1, ceilingAt: 2 });
      writeFileSync(file, markerLine.repeat(5));
      const obs = watcher.observe("d", file);
      assert.equal(obs?.count, 5);
      assert.equal(obs?.event, null);
    });
  });

  it("resets when the session file shrinks (rotation)", () => {
    withTempDir((dir) => {
      const file = join(dir, "session.jsonl");
      const watcher = createCompactionWatcher();
      writeFileSync(file, markerLine.repeat(5));
      assert.equal(watcher.observe("e", file)?.count, 5);

      writeFileSync(file, `{"type":"session","id":"2"}\n`);
      assert.equal(watcher.observe("e", file)?.count, 0);
    });
  });

  it("returns null for a missing file and release clears state", () => {
    withTempDir((dir) => {
      const file = join(dir, "session.jsonl");
      const watcher = createCompactionWatcher();
      assert.equal(watcher.observe("f", file), null);

      writeFileSync(file, markerLine);
      assert.equal(watcher.observe("f", file)?.count, 1);
      watcher.release("f");
      // A fresh entry re-scans the file from the start.
      assert.equal(watcher.observe("f", file)?.count, 1);
    });
  });

  it("formats the steer/line messages with name, count, and thresholds", () => {
    const first = formatCompactionWarnSteer("u18-r1", 6, 1);
    assert.ok(first.includes(".tmp/u18-r1/state.md"));
    assert.ok(first.includes("compacted 6 times"));
    assert.ok(first.includes("ask_question"));
    assert.ok(!first.includes("#2"), "first checkpoint is unnumbered");

    const repeat = formatCompactionWarnSteer("u18-r1", 12, 2);
    assert.ok(repeat.includes("checkpoint #2"));
    assert.ok(repeat.includes("NO new evidence"));
    assert.ok(repeat.includes(".tmp/u18-r1/state.md"));

    const line = formatCompactionCeilingLine("u18-r1", 6);
    assert.ok(line.includes("u18-r1"));
    assert.ok(line.includes("compaction ceiling (6)"));
    assert.ok(line.includes(".tmp/u18-r1/state.md"));

    const steer = formatCompactionCeilingSteer("u18-r1", 6);
    assert.ok(steer.includes("STOP iterating"));
    assert.ok(steer.includes(".tmp/u18-r1/state.md"));
    assert.ok(steer.includes("ask_question"));
  });
});

// Regression contract for the misty-forest failure: provider outcome is not
// process-exit evidence. Real poller + watcher + persisted admission bookkeeping;
// only the Rex process probe is controlled. No live models, panes or home config.
describe("provider-error settlement regression", { timeout: 5000 }, () => {
  let dir: string;
  const providerError = "400: request exceeds the context window: prompt + max tokens exceeds context";
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "provider-settlement-"))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function sidecar(session: string) {
    writeFileSync(session + ".exit", JSON.stringify({ type: "error", stopReason: "error", errorMessage: providerError }));
  }
  async function poller() { return (await import("../pi-extension/subagents/mux.ts")).pollForExit; }
  function child(index: number) {
    const events: string[] = [];
    const controller = new AbortController();
    const running: import("../pi-extension/subagents/runtime.ts").RunningSubagent = {
      id: `child-${index}`, name: `builder-${index}`, task: "fixture", surface: `synthetic-pane-${index}`,
      startTime: Date.now(), sessionFile: join(dir, `child-${index}.jsonl`),
      onePhase: true, interactive: false, statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }),
    };
    // Minimal persisted ownership fixture at the releaseWorkspaceClaim boundary.
    const directory = join(dir, `workspace-${index}`); mkdirSync(directory, { mode: 0o700 });
    running.workspaceClaim = { version: 1, directory, name: running.name, access: "write", attempt: index.toString(16).padStart(32, "0"), session: running.sessionFile };
    writeFileSync(join(directory, "state.json"), JSON.stringify({ version: 1, claims: [running.workspaceClaim] }), { mode: 0o600 });
    const deps: import("../pi-extension/subagents/runtime.ts").WatcherDependencies = {
      getExitProbe: () => () => 0,
      getModuleAbortSignal: () => controller.signal,
      pollForExit: async () => { throw new Error("poller must be configured"); },
      observeRunningSubagent() {}, deliverPendingQuestion() {},
      readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }),
      closeSurface: () => { events.push("close"); },
      remove: () => { events.push("remove"); }, release: () => { events.push("release-watcher"); },
    };
    return { running, deps, events, controller };
  }
  async function tree() {
    const limits = await import("../pi-extension/subagents/delegation-limits.ts");
    mkdirSync(join(dir, ".pi"));
    writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 3, maxDepth: 1, maxTotalLaunches: 5 }));
    const parent = join(dir, "parent.jsonl"); writeFileSync(parent, "");
    const opened = await limits.openDelegationTree({ cwd: dir, sessionFile: parent });
    assert.ok(opened);
    return { limits, opened };
  }

  it("keeps provider failure metadata AND authoritative numeric exit evidence", async () => {
    const poll = await poller();
    for (const code of [0, 7]) {
      const sessionFile = join(dir, `exit-${code}`); sidecar(sessionFile);
      let probes = 0;
      const result = await poll("synthetic-pane", new AbortController().signal, {
        interval: 1, sessionFile, exitProbe: () => { probes++; return code; },
      }, async () => "");
      assert.ok(probes > 0, "error sidecar must not bypass the process-exit probe");
      assert.equal(result.completionEvidence, "exit-probe");
      assert.equal(result.exitCode, code, "OS exit code must not be replaced with synthetic provider code 1");
      assert.equal(result.errorMessage, providerError, "a zero OS exit must not erase the provider failure");
    }
  });

  it("waits through a running process after the error sidecar before settling", async () => {
    const poll = await poller(), f = child(1); sidecar(f.running.sessionFile);
    let exited = false, ticks = 0;
    const result = await poll(f.running.surface, f.controller.signal, {
      interval: 1, sessionFile: f.running.sessionFile,
      exitProbe: () => exited ? 0 : "running",
      onTick: () => { ticks++; exited = true; },
    }, async () => "");
    assert.equal(ticks, 1, "must observe running state before the controlled exit transition");
    assert.equal(result.completionEvidence, "exit-probe");
    assert.equal(result.errorMessage, providerError);
  });

  it("tolerates observing the legacy sidecar between file creation and completed JSON write", async () => {
    const poll = await poller(), f = child(1);
    writeFileSync(f.running.sessionFile + ".exit", "{");
    let exited = false;
    const result = await poll(f.running.surface, f.controller.signal, {
      interval: 1, sessionFile: f.running.sessionFile,
      exitProbe: () => exited ? 0 : "running",
      onTick: () => { sidecar(f.running.sessionFile); exited = true; },
    }, async () => "");
    assert.equal(result.completionEvidence, "exit-probe");
    assert.equal(result.errorMessage, providerError);
  });

  it("retains tracking and the pane when provider outcome has no confirmed process exit", async () => {
    const f = child(1);
    // Boundary fixture: whatever the poller's deadline/fallback policy, weak
    // provider evidence must never destroy the remaining means of reconciliation.
    f.deps.pollForExit = async () => ({ reason: "error", exitCode: 1, errorMessage: providerError });
    await watchSubagent(f.running, f.controller.signal, f.deps);
    assert.ok(!f.events.includes("close"), "must preserve the process-exit evidence source");
    assert.ok(!f.events.includes("remove"), "must preserve control/inspection identity");
    assert.equal(f.running.trackingState, "retained-uncertain");
    assert.equal(JSON.parse(readFileSync(join(f.running.workspaceClaim!.directory, "state.json"), "utf8")).claims.length, 1);
  });

  it("retains uncertain exits and durable provider evidence at the confirmation deadline", async () => {
    const poll = await poller();
    for (const [index, probeResult] of ["running", "unknown", NaN].entries()) {
      const f = child(index + 1); sidecar(f.running.sessionFile);
      let probes = 0, screens = 0;
      f.deps.getExitProbe = () => () => { probes++; return probeResult as any; };
      f.deps.pollForExit = (surface, signal, options) => poll(surface, signal, { ...options, exitConfirmationTimeoutMs: 0 }, async () => { screens++; return "__SUBAGENT_DONE_0__"; });
      const result = await watchSubagent(f.running, f.controller.signal, f.deps);
      assert.match(result.error!, /exit remains unconfirmed.*retained/);
      assert.equal(result.errorMessage, providerError);
      assert.equal(f.running.trackingState, "retained-uncertain");
      assert.deepEqual(f.events, ["release-watcher"]);
      assert.equal(probes, 1); assert.equal(screens, 0, "screen sentinel must not override unconfirmed process state");
      assert.equal(existsSync(f.running.sessionFile + ".exit"), true);
      assert.equal(JSON.parse(readFileSync(join(f.running.workspaceClaim!.directory, "state.json"), "utf8")).claims.length, 1);
    }
  });

  it("cancels while awaiting exit without removing tracking, claims or provider evidence", async () => {
    const poll = await poller(), f = child(1); sidecar(f.running.sessionFile);
    f.deps.getExitProbe = () => () => "running";
    f.deps.observeRunningSubagent = () => f.controller.abort();
    f.deps.pollForExit = (surface, signal, options) => poll(surface, signal, options, async () => "");
    const result = await watchSubagent(f.running, f.controller.signal, f.deps);
    assert.equal(result.error, "cancelled");
    assert.equal(f.running.trackingState, "retained-uncertain");
    assert.deepEqual(f.events, ["release-watcher"]);
    assert.equal(existsSync(f.running.sessionFile + ".exit"), true);
    assert.equal(JSON.parse(readFileSync(join(f.running.workspaceClaim!.directory, "state.json"), "utf8")).claims.length, 1);
  });

  it("frees all three failed builders' active slots after confirmed exits without editing pinned limits", async () => {
    const poll = await poller(), { limits, opened } = await tree();
    const children = [child(1), child(2), child(3)];
    for (const f of children) {
      f.running.delegationReservation = await limits.reserveDelegation(opened, {
        childSession: f.running.sessionFile, attempt: f.running.id, depth: 1,
      });
      sidecar(f.running.sessionFile);
      f.deps.pollForExit = (surface, signal, options) => poll(surface, signal, { ...options, interval: 1 }, async () => "");
    }
    await assert.rejects(limits.reserveDelegation(opened, { childSession: join(dir, "blocked"), attempt: "blocked", depth: 1 }), /active limit/);
    const results = await Promise.all(children.map(f => watchSubagent(f.running, f.controller.signal, f.deps)));
    const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const state = JSON.parse(readFileSync(join(opened.directory, "state.json"), "utf8"));
    assert.equal(state.attempts.filter((a: any) => a.active).length, 0, "provider failure must not strand three confirmed-exited attempts");
    assert.equal(state.policy.maxActive, 3, "must not widen policy to hide the leak");
    for (let i = 0; i < children.length; i++) {
      assert.equal(results[i].errorMessage, providerError);
      const publication = publishWatchedResult(children[i].running, results[i], { resumed: false }, () => {});
      const evidence = readAttemptResult(publication.resultRef, children[i].running);
      assert.equal(evidence.outcome, "failed", "graceful OS exit 0 must not publish provider success");
      assert.equal(evidence.failure, "provider"); assert.equal(evidence.process.reportedExitCode, 0);
      assert.equal(children[i].events.filter(e => e === "close").length, 1);
      assert.equal(children[i].events.filter(e => e === "remove").length, 1);
      assert.equal(JSON.parse(readFileSync(join(children[i].running.workspaceClaim!.directory, "state.json"), "utf8")).claims.length, 0);
      assert.equal(existsSync(children[i].running.sessionFile + ".exit"), false);
    }
    await limits.reserveDelegation(opened, { childSession: join(dir, "replacement"), attempt: "replacement", depth: 1 });
  });

  it("still charges failed settled attempts against the cumulative launch budget", async () => {
    const { limits, opened } = await tree();
    for (let i = 1; i <= 5; i++) {
      const reservation = await limits.reserveDelegation(opened, { childSession: join(dir, `budget-${i}`), attempt: `budget-${i}`, depth: 1 });
      await limits.finishDelegation(reservation);
    }
    await assert.rejects(limits.reserveDelegation(opened, { childSession: join(dir, "sixth"), attempt: "sixth", depth: 1 }), /total launch limit/);
  });
});

describe("stuck audit session reproduction", () => {
  // The historical parent advertised the pre-correlation reply shape and used
  // terminal steering. Its child had already created a durable native question.
  // Replay that boundary with production question/input/steering handlers. Do
  // NOT make the expected fix clear a correlated question from ordinary input.
  async function replayUncorrelatedReply(check: (state: any) => void | Promise<void>) {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const keys = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_ACTIVITY_FILE", "PI_SUBAGENT_TREE_GRANT"];
    const saved = keys.map(key => process.env[key]);
    const countKey = Symbol.for("pi-subagents/running-children-count"), savedCount = (globalThis as any)[countKey];
    const handlers = new Map<string, Function[]>(), tools: any[] = [];
    const api = (subagentsModule as any).__test__, map = api.runningSubagents as Map<string, any>;
    const running = { id: "audit-replay", name: "audit-replay", agent: "worker", task: "audit", surface: "fixture-pane", startTime: Date.now(), sessionFile, statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }) };
    let exits = 0, terminalInputs = 0;
    const ctx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} }, shutdown() { exits++; } };
    const emit = async (name: string, event: any = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
    const child = {
      on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
      registerTool(tool: any) { tools.push(tool); }, registerShortcut() {}, getAllTools() { return []; },
      sendUserMessage(text: string) {
        void emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } });
      },
    } as any;
    try {
      assert.equal(map.has(running.id), false);
      Object.assign(process.env, { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_ID: running.id, PI_SUBAGENT_NAME: running.name, PI_SUBAGENT_AGENT: "worker", PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_ACTIVITY_FILE: join(dir, "activity.json") });
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      // Parent and child run in separate processes. The parent's tracked audit
      // must not masquerade as a grandchild and independently block auto-exit.
      (globalThis as any)[countKey] = () => 0;
      writeFileSync(sessionFile, JSON.stringify(SESSION_HEADER) + "\n");
      subagentDoneExtension(child); await emit("session_start"); await emit("agent_start");
      const ask = await tools.find(tool => tool.name === "ask_question").execute("ask", { question: "Stop with existing findings or run one corrected probe?" });
      assert.ok(ask.details.questionId, "must exercise native correlation, not the legacy question branch");
      const pointer = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, "current.json"), "utf8"));
      const questionFile = join(`${sessionFile}.native-messaging`, pointer.incarnation, `question-${ask.details.questionId}.json`);
      const readQuestion = () => JSON.parse(readFileSync(questionFile, "utf8"));
      map.set(running.id, running);
      for (const message of ["Yes, perform the corrected probe", "Return your existing findings now", "Stop additional work and return now"]) {
        // Historical transport replay deliberately bypasses the newly enforced
        // parent tool gate; raw terminal input must still not answer a question.
        assert.deepEqual(api.steerSubagent(running, message, () => { terminalInputs++; }), { ok: true });
        // Terminal transport really did reach the model in the original session.
        // Emit its observed input separately; no native envelope/receipt exists.
        await emit("input", { source: "interactive", text: message });
        await emit("agent_start");
        const final = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Audit findings complete" }] };
        appendFileSync(sessionFile, JSON.stringify({ type: "message", message: final }) + "\n");
        await emit("agent_end", { messages: [final] });
      }
      await check({ readQuestion, exits, terminalInputs, running, map, async answerCorrelated() {
        const { sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
        const receipt = await sendNativeMessage({ sessionFile, attempt: running.id, questionId: ask.details.questionId, message: "Return the completed audit", timeoutMs: 1000 });
        await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
        return { receipt, exits };
      } });
    } finally {
      await emit("session_shutdown", { reason: "quit" });
      map.delete(running.id);
      if (savedCount === undefined) delete (globalThis as any)[countKey]; else (globalThis as any)[countKey] = savedCount;
      keys.forEach((key, i) => restoreEnvVar(key, saved[i]));
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("reproduces final answers with auto-exit suppressed by an unanswered correlated question", { timeout: 5000 }, async () => {
    await replayUncorrelatedReply(({ exits, terminalInputs, readQuestion, map, running }) => {
      assert.equal(terminalInputs, 3, "the worker received and answered every ordinary input");
      assert.equal(exits, 0, "auto-exit must remain suppressed while the durable question is pending");
      assert.equal(readQuestion().state, "pending");
      assert.equal(map.get(running.id), running, "the parent still tracks the child despite its final answers");
      const activity = readSubagentActivityFile(process.env.PI_SUBAGENT_ACTIVITY_FILE!, running.id);
      assert.equal(activity.ok, true);
      if (activity.ok) assert.equal(activity.activity.phase, "waiting");
    });
  });

  it("a runtime-observed correlated reply releases the same parked worker's auto-exit guard", { timeout: 5000 }, async () => {
    await replayUncorrelatedReply(async ({ answerCorrelated, readQuestion }) => {
      const corrected = await answerCorrelated();
      assert.equal(corrected.receipt.status, "runtime-observed");
      assert.equal(readQuestion().state, "answered");
      assert.equal(corrected.exits, 1, "changing reply correlation alone makes the same final answer request shutdown");
    });
  });

  it("REGRESSION: terminal steering refuses the parked worker before injection and exposes exact recovery", { timeout: 5000 }, async () => {
    await replayUncorrelatedReply(({ readQuestion, exits, running }) => {
      assert.equal(exits, 0); assert.equal(readQuestion().state, "pending");
      let injected = 0;
      const result = (subagentsModule as any).__test__.handleSubagentSteer({ name: running.name, message: "Return now" }, () => { injected++; });
      assert.equal(injected, 0); assert.equal(result.isError, true);
      assert.equal(result.details.questionId, readQuestion().questionId);
      assert.match(result.content[0].text, /subagent_message\(/);
    });
  });

  it("REGRESSION: externally removed pane must stop active tracking without caller cancellation", { timeout: 5000 }, async (t) => {
    const { pollForExit } = await import("../pi-extension/subagents/mux.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), activityFile = join(dir, "activity.json");
    const abort = new AbortController();
    const start = 1_000_000;
    const running: any = { id: "removed-audit", name: "removed-audit", task: "audit", surface: "fixture-pane", parentSessionId: "parent", startTime: start, sessionFile, onePhase: true, statusState: createStatusState({ source: "pi", startTimeMs: start }) };
    const runtime = createLiveSubagentRuntime({ send() { throw new Error("must not steer a removed pane"); }, backendLabel: () => "fixture" });
    runtime.register(running);
    let settled = false, probes = 0, captures = 0, closes = 0, removals = 0, releases = 0;
    let watching: ReturnType<typeof watchSubagent> | undefined;
    try {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
      writeFileSync(sessionFile, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const recorder = createSubagentActivityRecorder({ runningChildId: running.id, activityFile });
      recorder.sessionStart(); recorder.agentStart(); recorder.agentEndWaiting();
      // Matches the original manually closed worker's final durable record.
      recorder.sessionShutdown("quit");
      const activity = readSubagentActivityFile(activityFile, running.id);
      assert.equal(activity.ok, true); if (activity.ok) running.activity = activity.activity;
      watching = watchSubagent(running, abort.signal, {
        // Preserve the historical collapsed null probe value as a regression
        // input. The fixed adapter now classifies observations separately;
        // legacy/invalid observations must still not poll a missing pane forever.
        getExitProbe: () => (() => { probes++; return null; }) as any,
        getModuleAbortSignal: () => abort.signal,
        pollForExit: (surface, signal, options) => pollForExit(surface, signal, options, async () => {
          captures++; throw new Error('block target "fixture-pane" not found: no open block has ID "fixture-pane"');
        }),
        observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen() { throw new Error("missing block"); },
        copyClaudeSession() { throw new Error("not a CLI child"); },
        closeSurface() { closes++; }, remove(id) { removals++; runtime.remove(id); }, release() { releases++; },
      }).then(result => { settled = true; return result; });
      // Advance the real poll loop through the 60-second observation grace;
      // no abort/cancellation may produce the state asserted below.
      for (let seconds = 0; seconds < 60 && !settled; seconds++) {
        await new Promise<void>(resolve => setImmediate(resolve));
        t.mock.timers.tick(1000);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(probes > 0 && captures > 0, "must reach the missing-block probe and capture paths");
      assert.equal(abort.signal.aborted, false);
      const status = runtime.inspect("parent", running.name) as any;
      const widget = (subagentsModule as any).__test__.renderSubagentWidgetLines([running], 140).join("\n");
      assert.equal(settled, true,
        `watcher keeps polling a removed pane with activity=done after 60 virtual seconds; tracking=${status.records[0].trackingState}; ${widget}`);
      const result = await watching;
      assert.equal(running.trackingState, "retained-uncertain");
      assert.equal(status.records[0].processState, "unknown");
      assert.match(widget, /0 active · 1 uncertain/);
      assert.equal(result.reportedExitCode, undefined, "missing pane must not fabricate process exit or success");
      assert.notEqual(result.error, "cancelled", "automatic reconciliation must not be credited to test cleanup");
      assert.equal(closes, 0); assert.equal(removals, 0); assert.equal(releases, 1);
    } finally {
      // Only teardown aborts the unresolved poller; assertions run beforehand.
      abort.abort(); await watching;
      t.mock.timers.reset(); rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("missing-pane observation acceptance", () => {
  // Added before the fix: missing is not numeric exit evidence. The recovery
  // grace bounds continuous loss, not the lifetime of a healthy long-running child.
  async function withWatcher(t: any, check: (f: any) => Promise<void>) {
    const { pollForExit } = await import("../pi-extension/subagents/mux.ts");
    const limits = await import("../pi-extension/subagents/delegation-limits.ts");
    const dir = realpathSync(createTestDir()), controller = new AbortController();
    let watching: Promise<any> | undefined;
    try {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 });
      mkdirSync(join(dir, ".pi"));
      writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 5 }));
      const sessionFile = join(dir, "child.jsonl"), parent = join(dir, "parent.jsonl");
      writeFileSync(parent, JSON.stringify(SESSION_HEADER) + "\n");
      writeFileSync(sessionFile, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map(e => JSON.stringify(e)).join("\n") + "\n");
      const tree = await limits.openDelegationTree({ cwd: dir, sessionFile: parent }); assert.ok(tree);
      const reservation = await limits.reserveDelegation(tree, { childSession: sessionFile, attempt: "observation-child", depth: 1 });
      const directory = join(dir, "workspace"); mkdirSync(directory, { mode: 0o700 });
      const claim = { version: 1, directory, name: "observation-child", access: "write", attempt: "a".repeat(32), session: sessionFile };
      const claimFile = join(directory, "state.json");
      writeFileSync(claimFile, JSON.stringify({ version: 1, claims: [claim] }), { mode: 0o600 });
      const running: any = { id: "observation-child", name: "observation-child", task: "fixture", parentSessionId: "parent", surface: "fixture-pane", sessionFile, startTime: Date.now(), onePhase: true, interactive: false, delegationReservation: reservation, workspaceClaim: claim, statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }) };
      const calls = { probes: 0, captures: 0, close: 0, remove: 0, finish: 0, release: 0, steer: 0 };
      const runtime = createLiveSubagentRuntime({ send() { calls.steer++; }, backendLabel: () => "fixture" }); runtime.register(running);
      let probe: any = "unknown", screenError: string | undefined = "Rex backend unavailable: fixture connection failed", settled = false;
      const deps: any = {
        isCurrent: () => runtime.runningSubagents.get(running.id) === running,
        getExitProbe: () => () => { calls.probes++; if (probe instanceof Error) throw probe; return probe; },
        getModuleAbortSignal: () => controller.signal,
        pollForExit: (surface: string, signal: AbortSignal, options: any) => pollForExit(surface, signal, options, async () => { calls.captures++; if (screenError !== undefined) throw new Error(screenError); return ""; }),
        observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen: () => "", copyClaudeSession() { throw Error("not a CLI child"); },
        finishDelegation: async (r: any) => { calls.finish++; await limits.finishDelegation(r); },
        closeSurface() { calls.close++; }, remove(id: string) { calls.remove++; runtime.remove(id); }, release() { calls.release++; },
      };
      watching = watchSubagent(running, controller.signal, deps).then(result => { settled = true; return result; });
      const advance = async (seconds: number) => {
        for (let i = 0; i < seconds; i++) {
          await new Promise<void>(resolve => setImmediate(resolve)); t.mock.timers.tick(1000);
        }
        await new Promise<void>(resolve => setImmediate(resolve));
      };
      const ownership = () => ({ claims: JSON.parse(readFileSync(claimFile, "utf8")).claims.length, active: JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).attempts.filter((a: any) => a.active).length });
      await check({ running, runtime, calls, watching, advance, controller, ownership, settled: () => settled,
        setProbe(value: any) { probe = value; }, setScreenError(value: string | undefined) { screenError = value; },
      });
    } finally {
      // Teardown cancellation never supplies the settlement asserted by a test.
      controller.abort(); await watching; t.mock.timers.reset(); rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const loss of ["missing", "unknown", "probe-error"]) {
    it(`REGRESSION: persistent ${loss} observation settles uncertain with ownership and failure context`, { timeout: 5000 }, async t => {
      await withWatcher(t, async f => {
        f.setProbe(loss === "probe-error" ? new Error("Rex backend unavailable: fixture connection failed") : loss);
        if (loss === "missing") f.setScreenError('block target "fixture-pane" not found: no open block has ID "fixture-pane"');
        await f.advance(20);
        assert.equal(f.settled(), false, "allow a bounded recovery window, not immediate abandonment");
        await f.advance(40);
        assert.equal(f.controller.signal.aborted, false);
        assert.equal(f.settled(), true, "continuous observation loss must settle without caller cancellation by 60 virtual seconds");
        const result = await f.watching;
        assert.equal(f.running.trackingState, "retained-uncertain"); assert.equal(result.reportedExitCode, undefined);
        assert.notEqual(result.error, "cancelled");
        assert.match(result.error, loss === "missing" ? /missing|not found|no open block/i : /unavailable|connection failed/i);
        if (loss !== "missing") assert.doesNotMatch(result.error, /pane.*missing|block.*not found/i);
        assert.deepEqual(f.ownership(), { claims: 1, active: 1 });
        assert.equal(f.calls.close, 0); assert.equal(f.calls.remove, 0); assert.equal(f.calls.finish, 0); assert.equal(f.calls.release, 1);
        assert.throws(() => f.runtime.steerSubagent(f.running, "return now"), /reconcile/); assert.equal(f.calls.steer, 0);
        assert.equal(f.runtime.inspect("parent", f.running.name).records[0].processState, "unknown");
        assert.match((subagentsModule.__test__ as any).renderSubagentWidgetLines([f.running], 140).join("\n"), /0 active · 1 uncertain/);
        const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
        const notifications: any[] = [], published = publishWatchedResult(f.running, result, { resumed: false }, m => notifications.push(m));
        assert.notEqual(readAttemptResult(published.resultRef, f.running).outcome, "complete");
        assert.ok(notifications.every(m => m.details.outcome !== "complete"), "never send a successful completion notification");
        const probes = f.calls.probes; await f.advance(120); assert.equal(f.calls.probes, probes, "settlement must stop the owned poller");
      });
    });
  }

  for (const exitCode of [0, 7]) {
    it(`transient loss recovers, resets its streak and completes once on numeric exit ${exitCode}`, { timeout: 5000 }, async t => {
      await withWatcher(t, async f => {
        await f.advance(20); assert.equal(f.settled(), false);
        f.setProbe("running"); const captures = f.calls.captures;
        await f.advance(40); assert.equal(f.settled(), false); assert.equal(f.calls.captures, captures, "known running process skips failed screen capture");
        f.setProbe("unknown"); await f.advance(20);
        assert.equal(f.settled(), false, "separate short outages must not accumulate into a lifetime timeout");
        assert.equal(f.running.trackingState, undefined); assert.deepEqual(f.ownership(), { claims: 1, active: 1 });
        f.setProbe(exitCode); await f.advance(1);
        assert.equal(f.settled(), true); const result = await f.watching;
        assert.equal(result.reportedExitCode, exitCode); assert.equal(result.error, undefined);
        assert.deepEqual(f.ownership(), { claims: 0, active: 0 });
        assert.equal(f.calls.close, 1); assert.equal(f.calls.remove, 1); assert.equal(f.calls.finish, 1); assert.equal(f.calls.release, 1);
        const before = { ...f.calls }; await f.advance(120); assert.deepEqual(f.calls, before, "completion must not repeat cleanup");
      });
    });
  }

  it("successful screen observation resets loss without claiming the process exited", { timeout: 5000 }, async t => {
    await withWatcher(t, async f => {
      await f.advance(20); f.setScreenError(undefined); await f.advance(40);
      assert.equal(f.settled(), false); assert.equal(f.running.trackingState, undefined);
      assert.deepEqual(f.ownership(), { claims: 1, active: 1 });
      f.setScreenError("Rex backend unavailable again"); await f.advance(20);
      assert.equal(f.settled(), false, "screen recovery must reset the continuous loss streak");
      f.setProbe(0); await f.advance(1); const result = await f.watching;
      assert.equal(result.reportedExitCode, 0); assert.equal(f.calls.close, 1);
    });
  });

  it("REGRESSION: a transient probe exception can recover without abandoning the attempt", { timeout: 5000 }, async t => {
    await withWatcher(t, async f => {
      f.setProbe(new Error("Rex backend unavailable: fixture connection failed"));
      await f.advance(1);
      assert.equal(f.settled(), false, "an actionable adapter error must not bypass the recovery window");
      assert.equal(f.running.trackingState, undefined); assert.deepEqual(f.ownership(), { claims: 1, active: 1 });
      f.setProbe("running"); await f.advance(20); assert.equal(f.settled(), false);
      f.setProbe(0); await f.advance(1); const result = await f.watching;
      assert.equal(result.reportedExitCode, 0); assert.equal(result.error, undefined);
      assert.deepEqual(f.ownership(), { claims: 0, active: 0 });
      assert.equal(f.calls.close, 1); assert.equal(f.calls.finish, 1);
    });
  });

  it("cancellation during observation loss is prompt and leaves no polling timer or ownership release", { timeout: 5000 }, async t => {
    await withWatcher(t, async f => {
      await f.advance(10); assert.equal(f.settled(), false); f.controller.abort();
      const result = await f.watching; // No clock advance is needed to cancel.
      assert.equal(result.error, "cancelled"); assert.equal(result.reportedExitCode, undefined);
      assert.equal(f.running.trackingState, "retained-uncertain"); assert.deepEqual(f.ownership(), { claims: 1, active: 1 });
      assert.equal(f.calls.close, 0); assert.equal(f.calls.remove, 0); assert.equal(f.calls.finish, 0); assert.equal(f.calls.release, 1);
      assert.equal(f.runtime.inspect("parent", f.running.name).records[0].processState, "unknown");
      assert.match((subagentsModule.__test__ as any).renderSubagentWidgetLines([f.running], 140).join("\n"), /0 active · 1 uncertain/);
      // Also exercise the publication assertions while the automatic deadline
      // regressions are red; cancellation must never become successful output.
      const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
      const notifications: any[] = [], published = publishWatchedResult(f.running, result, { resumed: false }, m => notifications.push(m));
      assert.equal(readAttemptResult(published.resultRef, f.running).outcome, "cancelled");
      assert.equal(notifications.length, 1); assert.equal(notifications[0].details.outcome, "cancelled");
      const before = { ...f.calls }; await f.advance(120); assert.deepEqual(f.calls, before);
    });
  });

  it("late numeric exit after observation loss cannot publish or release a replacement attempt", { timeout: 5000 }, async t => {
    await withWatcher(t, async f => {
      const admission = f.runtime.trackWatcher(f.running);
      try {
        await f.advance(10); assert.equal(f.settled(), false);
        const replacement = { ...f.running, surface: "replacement-pane" }; f.runtime.register(replacement);
        f.setProbe(0); await f.advance(1); const result = await f.watching;
        assert.equal(result.reportedExitCode, undefined);
        assert.equal(admission.admit(true), false, "old completion cannot be admitted for publication");
        assert.equal(f.runtime.runningSubagents.get(replacement.id), replacement);
        assert.equal(replacement.trackingState, undefined);
        assert.deepEqual(f.ownership(), { claims: 1, active: 1 });
        assert.equal(f.calls.close, 0); assert.equal(f.calls.remove, 0); assert.equal(f.calls.finish, 0); assert.equal(f.calls.release, 0);
      } finally { admission.dispose(); }
    });
  });
});

describe("missing-pane Rex adapter acceptance", () => {
  // Invoke the real adapter against a private executable, in a subprocess with
  // no ambient Rex endpoint/environment. Unexpected CLI calls fail the fixture.
  const cases = [
    { name: "running child", out: { last_exit: null, child: { pid: 123, user_id: 42, name: "fixture" } }, expected: "running" },
    { name: "zero exit", out: { last_exit: { exit_code: 0 } }, expected: 0 },
    { name: "nonzero exit", out: { last_exit: { exit_code: 7 } }, expected: 7 },
    { name: "childless observation", out: { last_exit: null, child: null }, expected: "unknown" },
    { name: "confirmed missing block", err: 'block target "fixture-pane" not found: no open block has ID "fixture-pane"', code: 1, expected: "missing" },
    { name: "live Rex session-scoped missing block", err: 'Error: block target "fixture-pane" not found: session scope: no open block has ID "fixture-pane"', code: 1, expected: "missing" },
    { name: "different missing block", err: 'Error: block target "other-pane" not found: session scope: no open block has ID "other-pane"', code: 1, failure: /probe|unavailable/i },
    { name: "backend unavailable", err: "fixture backend unavailable: connection refused", code: 1, failure: /unavailable|connection refused/i },
    { name: "missing Rex executable", missingCli: true, failure: /ENOENT|not found|unavailable/i },
    { name: "malformed JSON", raw: "{", failure: /JSON|parse|malformed|invalid/i },
    { name: "malformed exit code", out: { last_exit: { exit_code: 1.5 } }, failure: /exit|integer|malformed|invalid/i },
  ];
  for (const c of cases) it(`classifies ${c.name} without conflating absence and process exit`, { timeout: 5000 }, () => {
    const dir = realpathSync(createTestDir()), bin = join(dir, "bin"); mkdirSync(bin);
    try {
      const cli = join(bin, c.missingCli ? "not-rex" : "rex");
      writeFileSync(cli, `#!${process.execPath}\nconst fs=require('fs');const args=process.argv.slice(2);fs.writeFileSync(process.env.FIXTURE_CALL,JSON.stringify(args));if(JSON.stringify(args)!==JSON.stringify(['-s','fixture-pane','block','call','-b','fixture-pane','process'])){console.error('unexpected fixture command');process.exit(90)}process.stdout.write(process.env.FIXTURE_OUT);process.stderr.write(process.env.FIXTURE_ERR);process.exit(Number(process.env.FIXTURE_CODE));\n`, { mode: 0o700 });
      const script = `import {readExitCode} from ${JSON.stringify(new URL("../pi-extension/subagents/rex.ts", import.meta.url).href)};try{console.log(JSON.stringify({kind:'return',value:readExitCode('fixture-pane')}))}catch(e){const parts=[];for(let c=e;c;c=c.cause)parts.push(c.message);console.log(JSON.stringify({kind:'throw',message:parts.join(': ')}))}`;
      const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 4000, encoding: "utf8", env: { HOME: dir, PATH: bin, FIXTURE_CALL: join(dir, "call.json"), FIXTURE_OUT: c.raw ?? JSON.stringify(c.out ?? {}), FIXTURE_ERR: c.err ?? "", FIXTURE_CODE: String(c.code ?? 0) } }));
      if (c.missingCli) assert.equal(existsSync(join(dir, "call.json")), false, "no ambient CLI fallback");
      else assert.deepEqual(JSON.parse(readFileSync(join(dir, "call.json"), "utf8")), ["-s", "fixture-pane", "block", "call", "-b", "fixture-pane", "process"]);
      if (c.failure) { assert.equal(result.kind, "throw", "infrastructure/malformed observations must remain actionable failures"); assert.match(result.message, c.failure); }
      else assert.deepEqual(result, { kind: "return", value: c.expected });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("watchSubagent characterization", () => {
  let dir: string;
  let dirs: string[];
  function newDir() { const path = createTestDir(); dirs.push(path); return path; }
  beforeEach(() => { dirs = []; dir = newDir(); });
  afterEach(() => { for (const path of dirs) rmSync(path, { recursive: true, force: true }); });

  function fixture() {
    const events: string[] = [];
    const moduleAbort = new AbortController();
    const running: any = { id: "id", name: "name", task: "task", surface: "pane", startTime: Date.now(), sessionFile: join(dir, "session") };
    const probe = () => 0;
    const deps: any = {
      getExitProbe: () => { events.push("probe"); return probe; },
      getModuleAbortSignal: () => moduleAbort.signal,
      pollForExit: async (surface: string, _signal: AbortSignal, options: any) => {
        assert.equal(surface, running.surface);
        assert.equal(options.interval, 1000);
        assert.equal(options.sessionFile, running.sessionFile);
        assert.equal(options.sentinelFile, running.sentinelFile);
        assert.equal(options.exitProbe, running.onePhase ? probe : undefined);
        events.push(options.exitProbe === probe ? "one-phase" : "shell");
        options.onTick();
        return { exitCode: 0, ...(options.exitProbe ? { completionEvidence: "exit-probe" } : {}) };
      },
      observeRunningSubagent: () => events.push("activity"),
      deliverPendingQuestion: () => events.push("question"),
      readScreen: () => "screen __SUBAGENT_DONE_123__\n",
      copyClaudeSession: () => { events.push("copy"); return { state: "available", path: "/tmp/transcript-id" }; },
      closeSurface: (surface: string) => { assert.equal(surface, running.surface); events.push("close"); },
      remove: (id: string) => { assert.equal(id, running.id); events.push("remove"); },
      release: (id: string) => { assert.equal(id, running.id); events.push("release"); },
    };
    return { running, deps, events, moduleAbort };
  }
  async function run(f: ReturnType<typeof fixture>, signal = new AbortController().signal) {
    return await watchSubagent(f.running, signal, f.deps);
  }

  // Acceptance boundary from the stuck-audit session: final assistant text
  // and activity=done are not process-exit evidence. External pane removal must
  // not manufacture success or erase ownership. Caller cancellation bounds this
  // characterization; it does NOT establish automatic missing-pane recovery.
  for (const surfaceState of ["running", "missing"] as const) {
    it(`audit lifecycle: completed text plus ${surfaceState} pane retains honest tracking`, async () => {
      const { pollForExit } = await import("../pi-extension/subagents/mux.ts");
      const f = fixture(), abort = new AbortController();
      f.running.onePhase = true; f.running.parentSessionId = "parent";
      f.running.sessionFile = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      f.running.statusState = createStatusState({ source: "pi", startTimeMs: Date.now() });
      const activityFile = join(dir, "audit-activity.json");
      const recorder = createSubagentActivityRecorder({ runningChildId: f.running.id, activityFile });
      recorder.sessionStart(); recorder.agentStart(); recorder.agentEndDone();
      if (surfaceState === "missing") recorder.sessionShutdown("quit");
      const activity = readSubagentActivityFile(activityFile, f.running.id);
      assert.equal(activity.ok, true);
      if (activity.ok) f.running.activity = activity.activity;
      let sends = 0, probes = 0, reads = 0, ticks = 0;
      const runtime = createLiveSubagentRuntime({ send: () => { sends++; }, backendLabel: () => "fixture" });
      runtime.register(f.running);
      f.deps.remove = (id: string) => { f.events.push("remove"); return runtime.remove(id); };
      f.deps.pollForExit = (surface: string, signal: AbortSignal, options: any) => pollForExit(surface, signal, {
        ...options, interval: 0,
        exitProbe: () => { probes++; return surfaceState === "running" ? "running" : "unknown"; },
        onTick: () => {
          ticks++;
          assert.equal(runtime.runningSubagents.size, 1, "done activity must not release ownership");
          // Explicit event-driven test stop, not a product timeout or exit signal.
          abort.abort();
        },
      }, async () => { reads++; throw new Error("fixture: block target not found"); });
      const result = await run(f, abort.signal);
      assert.equal(probes, 1); assert.equal(ticks, 1);
      assert.equal(reads, surfaceState === "missing" ? 1 : 0);
      assert.equal(result.error, "cancelled");
      assert.equal(result.reportedExitCode, undefined, "neither a final message nor a missing pane proves exit");
      assert.equal(f.running.trackingState, "retained-uncertain");
      assert.equal(runtime.runningSubagents.size, 1);
      assert.ok(!f.events.includes("remove")); assert.ok(!f.events.includes("close"));
      const status = runtime.inspect("parent", f.running.name) as any;
      assert.equal(status.records[0].processState, "unknown");
      const lines = (subagentsModule as any).__test__.renderSubagentWidgetLines([f.running], 140).join("\n");
      assert.match(lines, /0 active · 1 uncertain/);
      assert.match(lines, /process unknown/);
      assert.doesNotMatch(lines, /1 running|waiting · done/);
      assert.throws(() => runtime.steerSubagent(f.running, "return now"), /reconcile/);
      assert.equal(sends, 0, "do not inject input into an uncertain or already-removed pane");
    });
  }

  it("audit lifecycle: confirmed exit removes tracking and duplicate completion cannot reclaim it", async () => {
    const f = fixture(); f.running.onePhase = true;
    f.running.sessionFile = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
    const runtime = createLiveSubagentRuntime({ send: () => {}, backendLabel: () => "fixture" });
    runtime.register(f.running);
    const admission = runtime.trackWatcher(f.running);
    f.deps.isCurrent = () => runtime.runningSubagents.get(f.running.id) === f.running;
    f.deps.remove = (id: string) => { f.events.push("remove"); return runtime.remove(id); };
    try {
      const result = await run(f);
      assert.equal(result.output, "Here is my plan...");
      assert.equal(result.reportedExitCode, 0);
      assert.equal(runtime.runningSubagents.size, 0);
      assert.equal(admission.admit(true), true, "the completed watcher may publish after its own removal");
      const replacement = { ...f.running, name: "replacement" };
      runtime.register(replacement);
      assert.equal(admission.admit(true), false, "late publication must not target a replacement attempt");
      const cleanupEvents = () => f.events.filter(event => ["close", "remove", "release"].includes(event));
      const before = cleanupEvents();
      await run(f);
      assert.deepEqual(cleanupEvents(), before, "late watcher must not repeat close, removal or release");
      assert.equal(runtime.runningSubagents.get(f.running.id), replacement);
    } finally { admission.dispose(); }
  });

  it("classifies actual mux probe, screen, sidecar, and hook results without backend access", async () => {
    const { pollForExit } = await import("../pi-extension/subagents/mux.ts");
    const signal = new AbortController().signal;
    const screen = async () => "untrusted output __SUBAGENT_DONE_0__";
    const numeric = await pollForExit("surface", signal, { interval: 1, exitProbe: () => 0 }, screen);
    assert.equal(numeric.completionEvidence, "exit-probe");
    const unknown = await pollForExit("surface", signal, { interval: 1, exitProbe: () => "unknown" }, screen);
    assert.equal(unknown.reason, "sentinel"); assert.equal(unknown.completionEvidence, undefined);
    const hook = join(dir, "hook"); writeFileSync(hook, "");
    const fromHook = await pollForExit("surface", signal, { interval: 1, sentinelFile: hook, exitProbe: () => 0 }, screen);
    assert.equal(fromHook.reason, "sentinel"); assert.equal(fromHook.completionEvidence, undefined);
    const session = join(dir, "sidecar"); writeFileSync(session + ".exit", JSON.stringify({ type: "error" }));
    const fromSidecar = await pollForExit("surface", signal, { interval: 1, sessionFile: session, exitProbe: () => 0 }, screen);
    assert.equal(fromSidecar.reason, "error"); assert.equal(fromSidecar.completionEvidence, "exit-probe");
    assert.equal(fromSidecar.exitCode, 0); assert.ok(fromSidecar.errorMessage);
    // No-probe backends retain legacy outcome-only behavior, never exit proof.
    writeFileSync(session + ".exit", JSON.stringify({ type: "error" }));
    const legacySidecar = await pollForExit("surface", signal, { interval: 1, sessionFile: session }, screen);
    assert.equal(legacySidecar.reason, "error"); assert.equal(legacySidecar.completionEvidence, undefined);
    const invalid = await pollForExit("surface", signal, { interval: 1, exitProbe: () => NaN }, screen);
    assert.equal(invalid.completionEvidence, undefined);
  });
  it("does not touch replacement ownership when an old watcher resolves late", async () => {
    const f = fixture(); f.running.onePhase = true; f.running.delegationReservation = {};
    let resolve!: (result: any) => void, current = true, finish = 0;
    f.deps.isCurrent = () => current;
    f.deps.pollForExit = () => new Promise(r => { resolve = r; });
    f.deps.finishDelegation = async () => { finish++; };
    const watching = run(f); current = false;
    resolve({ exitCode: 0, completionEvidence: "exit-probe" });
    await watching;
    assert.equal(finish, 0);
    assert.deepEqual(f.events, ["probe"]);
  });

  it("does not extract or capture after shutdown followed by late completion", async () => {
    const f = fixture(); f.running.onePhase = true; f.running.delegationReservation = {};
    let resolve!: (result: any) => void, finish = 0, capture = 0;
    f.deps.pollForExit = () => new Promise(r => { resolve = r; });
    f.deps.captureBeforeRelease = () => { capture++; };
    f.deps.finishDelegation = async () => { finish++; };
    const abort = new AbortController(), watching = run(f, abort.signal);
    f.running.trackingState = "retained-uncertain"; f.running.retainedReason = "session-shutdown"; abort.abort();
    resolve({ exitCode: 0, completionEvidence: "exit-probe" });
    const result = await watching;
    assert.equal(result.error, "cancelled"); assert.equal(finish, 0);
    assert.deepEqual(f.events, ["probe", "release"]); assert.equal(capture, 1);
  });

  it("does not perform old-attempt work after managed finish yields to replacement", async () => {
    const f = fixture(); f.running.onePhase = true; f.running.delegationReservation = {};
    let current = true, release!: () => void, entered!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    f.deps.isCurrent = () => current;
    f.deps.pollForExit = async () => ({ exitCode: 0, completionEvidence: "exit-probe" });
    f.deps.finishDelegation = () => { entered(); return new Promise<void>(r => { release = r; }); };
    let capture = 0; f.deps.captureBeforeRelease = () => { capture++; };
    const watching = run(f); await started; current = false; release(); await watching;
    assert.equal(capture, 1); assert.deepEqual(f.events, ["probe"]);
  });

  it("publishes confirmed zero and nonzero exit evidence with runtime failure", async () => {
    const { publishWatchedResult, readAttemptResult } = await import('../pi-extension/subagents/results.ts');
    for (const code of [0, 7]) for (const failure of ['capture', 'finish', 'close', 'extraction'] as const) {
      dir = newDir(); const f = fixture(); f.running.onePhase = true;
      f.running.delegationReservation = {}; if (failure === 'extraction') f.running.cli = 'claude';
      f.deps.pollForExit = async () => ({ exitCode: code, completionEvidence: 'exit-probe' });
      let closes = 0;
      f.deps.captureBeforeRelease = () => { if (failure === 'capture') throw Error('capture failed'); };
      f.deps.finishDelegation = async () => { if (failure === 'finish') throw Error('finish failed'); };
      f.deps.closeSurface = () => { closes++; if (failure === 'close') throw Error('close failed'); };
      f.deps.readScreen = () => { throw Error('extraction failed'); };
      const result = await run(f), messages: any[] = [];
      const published = publishWatchedResult(f.running, result, { resumed: false }, m => messages.push(m));
      const e = readAttemptResult(published.resultRef, f.running);
      assert.equal(e.outcome, 'failed', `${failure} ${code}`); assert.equal(e.failure, 'runtime');
      assert.deepEqual(e.process, { reportedExitCode: code, osExit: 'unavailable' });
      assert.equal(messages.length, 1); assert.equal(messages[0].details.outcome, 'failed'); assert.equal(closes, failure === 'close' ? 1 : 0);
    }
  });

  it("publishes cancellation after a confirmed probe without losing the exit code", async () => {
    const { publishWatchedResult, readAttemptResult } = await import('../pi-extension/subagents/results.ts');
    for (const code of [0, 7]) {
      dir = newDir(); const f = fixture(), abort = new AbortController(); f.running.onePhase = true;
      f.deps.pollForExit = async () => ({ exitCode: code, completionEvidence: 'exit-probe' });
      f.deps.captureBeforeRelease = () => abort.abort();
      const result = await watchSubagent(f.running, abort.signal, f.deps);
      const publication = publishWatchedResult(f.running, result, { resumed: false }, () => {});
      const e = readAttemptResult(publication.resultRef, f.running);
      assert.equal(e.outcome, 'cancelled'); assert.equal(e.failure, 'watcher-cancelled'); assert.equal(e.process.reportedExitCode, code);
    }
  });

  it("retains confirmed-probe failures without repeating capture, finish, or close", async () => {
    for (const failure of ["extraction", "capture", "finish", "close"] as const) {
      const f = fixture(); f.running.onePhase = true; f.running.delegationReservation = {};
      f.deps.pollForExit = async () => ({ exitCode: 7, completionEvidence: "exit-probe" });
      let captures = 0, finishes = 0, closes = 0;
      if (failure === "extraction") { f.running.structuredOutput = {}; }
      f.deps.captureBeforeRelease = () => { captures++; if (failure === "capture") throw Error("capture failure"); };
      f.deps.finishDelegation = async () => { finishes++; if (failure === "finish") throw Error("finish failure"); };
      f.deps.closeSurface = () => { closes++; if (failure === "close") throw Error("close failure"); };
      const result = await run(f);
      assert.equal(result.reportedExitCode, 7, failure);
      assert.equal(f.running.trackingState, "retained-uncertain", failure);
      assert.equal(captures, 1, failure);
      assert.equal(finishes, failure === "finish" || failure === "close" ? 1 : 0, failure);
      assert.equal(closes, failure === "close" ? 1 : 0, failure);
      assert.ok(!f.events.includes("remove"), failure);
      assert.deepEqual(f.events, ["probe", "release"], failure);
    }
  });

  it("captures the completed attempt before awaiting managed release", async () => {
    const f = fixture();
    f.running.onePhase = true;
    f.running.delegationReservation = {} as any;
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { captureStructuredResultSnapshot, createStructuredResultProof, createStructuredResultPublicationOwner, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const validator = new StructuredOutputValidator();
    const prepared = await validator.prepare('{"type":"string"}');
    if (prepared.status !== "valid") throw new Error("schema preparation failed");
    const session = f.running.sessionFile;
    f.running.structuredOutput = persistStructuredContract(session, prepared.descriptor);
    f.running.entryCountBefore = 1;
    writeFileSync(session, '{"type":"session","id":"header"}\n{"type":"message","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"\\\"first\\\""}]}}\n');
    let captured: ReturnType<typeof captureStructuredResultSnapshot> | undefined, release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.deps.pollForExit = async () => ({ exitCode: 0, completionEvidence: "exit-probe" });
    f.deps.captureBeforeRelease = () => { captured = captureStructuredResultSnapshot(f.running, 1); };
    f.deps.finishDelegation = async () => { entered(); await blocked; };
    try {
      const watching = run(f);
      await Promise.race([started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("managed release not entered")), 200))]);
      appendFileSync(session, '{"type":"message","message":{"role":"assistant","stopReason":"error","errorMessage":"later error","content":[{"type":"text","text":"later"}]}}\n');
      release(); const result = await watching;
      assert.equal(result.output, '"first"');
      assert.equal(result.providerErrorFromSession, undefined);
      assert.ok(captured);
      assert.equal(captured.output, '"first"');
      assert.equal(captured.end, 2);
      assert.equal((await createStructuredResultProof(captured, validator)).outcome.status, "valid");
      const owner = createStructuredResultPublicationOwner({ send: () => {}, diagnose: () => {} });
      try {
        const published = await owner.publish(f.running, result, { resumed: false, snapshot: captured });
        assert.equal((readAttemptResult(published.resultRef, f.running).verification as any).status, "valid");
      } finally { await owner.close(); }
    } finally { release(); await validator.dispose(); }
  });
  it("releases only a confirmed managed completion, not cancellation or sidecar status", async () => {
    const { openDelegationTree, reserveDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 3 }));
    const parent = join(dir, "root.jsonl"); writeFileSync(parent, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: parent }))!;
    const f = fixture(); f.running.delegationReservation = await reserveDelegation(tree, { childSession: f.running.sessionFile, attempt: "first", depth: 1 });
    f.deps.pollForExit = async () => ({ reason: "error", exitCode: 1 });
    await run(f);
    await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "other"), attempt: "second", depth: 1 }), /active/i);
    const abort = new AbortController(); abort.abort();
    f.deps.pollForExit = async () => { throw new Error("aborted"); };
    assert.equal((await run(f, abort.signal)).error, "cancelled");
    await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "other"), attempt: "third", depth: 1 }), /active/i);
    const { pollForExit } = await import("../pi-extension/subagents/mux.ts");
    f.running.onePhase = true;
    f.deps.pollForExit = () => pollForExit("surface", new AbortController().signal, { interval: 1, exitProbe: () => "unknown" }, async () => "__SUBAGENT_DONE_0__");
    await run(f);
    await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "other"), attempt: "screen", depth: 1 }), /active/i);
    for (const weak of [{ reason: "sentinel", exitCode: 0 }, { reason: "done", exitCode: 0 }, { reason: "sentinel", exitCode: 0, completionEvidence: "screen" }, { reason: "sentinel", exitCode: 0, completionEvidence: "hook" }]) {
      f.deps.pollForExit = async () => weak;
      await run(f);
      await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "other"), attempt: "weak", depth: 1 }), /active/i);
    }
    assert.equal(f.running.trackingState, "retained-uncertain");
    // An independent confirmed-exit scenario, not a retry/unlock of the abandoned watcher.
    const confirmed = fixture();
    confirmed.running.onePhase = true;
    confirmed.running.delegationReservation = f.running.delegationReservation;
    confirmed.deps.pollForExit = () => pollForExit("surface", new AbortController().signal, { interval: 1, exitProbe: () => 0 }, async () => "");
    await run(confirmed);
    const second = await reserveDelegation(tree, { childSession: join(dir, "other"), attempt: "fourth", depth: 1 });
    await run(confirmed); // late completion of the first attempt cannot release the second
    await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "another"), attempt: "fifth", depth: 1 }), /active/i);
    assert.ok(second);
  });

  it("reads Pi summary, identity and stats; ticks and cleans up in order", async () => {
    const f = fixture();
    f.running.onePhase = true;
    f.running.sessionFile = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
    const result = await run(f);
    assert.equal(result.summary, "Here is my plan...");
    assert.equal(result.sessionId, "sess-001");
    assert.equal(result.sessionFile, f.running.sessionFile);
    assert.equal(result.exitCode, 0);
    assert.equal(result.reportedExitCode, 0); assert.equal(result.output, "Here is my plan..."); assert.equal(result.outputKind, "assistant");
    assert.ok(result.stats);
    assert.deepEqual(f.events, ["probe", "one-phase", "activity", "question", "close", "remove", "release"]);
  });

  it("characterizes resumed watcher extraction before the resume delivery boundary", async () => {
    const f = fixture();
    f.running.sessionFile = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
    // The watcher reads the whole session; the caller must restrict a resumed
    // attempt to entries after its pre-launch boundary before publication.
    const boundary = countSessionEntryLines(f.running.sessionFile);
    const result = await run(f);
    assert.equal(result.summary, "Here is my plan...");
    assert.equal(findLastAssistantMessage(getNewEntries(f.running.sessionFile, boundary)), null);
    appendFileSync(f.running.sessionFile, JSON.stringify(ASSISTANT_MSG_2) + "\n");
    assert.equal(findLastAssistantMessage(getNewEntries(f.running.sessionFile, boundary)), "Updated plan with details.");
  });

  it("uses Pi missing and empty output fallbacks and error message", async () => {
    for (const [present, exitCode, errorMessage, expected] of [
      [false, 0, undefined, "Sub-agent exited without output"],
      [true, 2, undefined, "Sub-agent exited with code 2"],
      [false, 1, "overload", "Subagent error: overload"],
    ] as const) {
      dir = newDir(); const f = fixture();
      if (present) writeFileSync(f.running.sessionFile, "");
      f.deps.pollForExit = async () => ({ exitCode, errorMessage });
      const result = await run(f);
      assert.equal(result.summary, expected);
      assert.equal(result.output, undefined); assert.equal(result.outputKind, "missing");
      assert.equal(result.errorMessage, errorMessage);
    }
  });

  it("uses Claude sentinel, copies transcript and removes both artifacts", async () => {
    const f = fixture(); f.running.cli = "claude"; f.running.sentinelFile = join(dir, "done");
    writeFileSync(f.running.sentinelFile, " answer \n");
    writeFileSync(f.running.sentinelFile + ".transcript", "path");
    f.deps.copyClaudeSession = (path: string) => {
      assert.ok(existsSync(path)); assert.ok(existsSync(path + ".transcript"));
      f.events.push("copy"); return { state: "available", path: "/tmp/transcript-id" };
    };
    // Inspect cleanup before fixture directory removal.
    f.deps.closeSurface = (surface: string) => {
      assert.equal(surface, f.running.surface);
      assert.equal(existsSync(f.running.sentinelFile), false);
      assert.equal(existsSync(f.running.sentinelFile + ".transcript"), false);
      f.events.push("close");
    };
    const result = await run(f);
    assert.equal(result.summary, "answer"); assert.equal(result.claudeSessionId, "transcript-id");
    assert.deepEqual(f.events, ["shell", "activity", "question", "copy", "close", "remove", "release"]);
  });

  it("falls back to Claude screen and then exit text", async () => {
    const f = fixture(); f.running.cli = "claude";
    assert.equal((await run(f)).summary, "screen");
    dir = newDir(); const g = fixture(); g.running.cli = "claude";
    g.deps.readScreen = () => ""; g.deps.pollForExit = async () => ({ exitCode: 3 });
    assert.equal((await run(g)).summary, "Claude Code exited with code 3");
    dir = newDir(); const h = fixture(); h.running.cli = "claude";
    h.deps.readScreen = () => "";
    assert.equal((await run(h)).summary, "Claude Code exited without output");
  });

  it("retains Pi exit and provider error metadata when assistant text wins", async () => {
    const f = fixture();
    f.running.sessionFile = createSessionFile(dir, [SESSION_HEADER, ASSISTANT_MSG]);
    f.deps.pollForExit = async () => ({ exitCode: 7, errorMessage: "provider error" });
    const result = await run(f);
    assert.equal(result.summary, "Here is my plan...");
    assert.equal(result.exitCode, 7);
    assert.equal(result.sessionFile, f.running.sessionFile);
    assert.equal(result.errorMessage, "provider error");
  });

  it("excludes inherited fork content when an initial attempt has no new output", async () => {
    const f = fixture();
    f.running.sessionFile = createSessionFile(dir, [{ ...SESSION_HEADER, parentSession: "/parent.jsonl" }, USER_MSG, ASSISTANT_MSG]);
    f.running.entryCountBefore = countSessionEntryLines(f.running.sessionFile);
    const result = await run(f);
    assert.equal(result.output, undefined);
    assert.equal(result.outputKind, "missing");
    assert.equal(result.summary, "Sub-agent exited without output");
  });

  it("publishes initial and resumed aborted partial assistant output as cancelled", async () => {
    const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(); f.running.task = "";
    const aborted = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted" } };
    f.running.sessionFile = createSessionFile(dir, [SESSION_HEADER, aborted]);
    const result = await run(f); assert.equal(result.assistantAborted, true);
    let message: any; const first = publishWatchedResult(f.running, result, { resumed: false }, m => { message = m; });
    assert.equal(readAttemptResult(first.resultRef, f.running).outcome, "cancelled"); assert.equal(message.details.taskDigest, createHash("sha256").update("").digest("hex"));
    const resumed = { ...f.running, id: "resume-aborted" };
    const second = publishWatchedResult(resumed, result, { resumed: true, entryCountBefore: 1 }, () => {});
    assert.equal(readAttemptResult(second.resultRef, resumed).outcome, "cancelled");
  });

  it("publishes actual watcher evidence and excludes old output on resume", async () => {
    const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    f.running.sessionFile = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
    const boundary = countSessionEntryLines(f.running.sessionFile);
    const result = await run(f);
    const initial = publishWatchedResult(f.running, result, { resumed: false }, () => {});
    assert.equal(readAttemptResult(initial.resultRef, f.running).outcome, "complete");
    const resumed = { ...f.running, id: "resume-id" };
    let message: any;
    const p = publishWatchedResult(resumed, result, { resumed: true, entryCountBefore: boundary }, m => { message = m; });
    assert.equal(readAttemptResult(p.resultRef, resumed).outcome, "unknown");
    assert.ok(!message.content.includes("Here is my plan..."));
  });

  it("classifies caller and module abort differently from poll failure", async () => {
    for (const kind of ["caller", "module", "failure"]) {
      dir = newDir(); const f = fixture(); const caller = new AbortController();
      f.deps.pollForExit = async (_surface: string, signal: AbortSignal) => {
        if (kind === "caller") caller.abort();
        if (kind === "module") f.moduleAbort.abort();
        assert.equal(signal.aborted, kind !== "failure");
        throw new Error("poll failed");
      };
      const result = await run(f, caller.signal);
      assert.equal(result.error, kind === "failure" ? "poll failed" : "cancelled");
      assert.equal(result.reportedExitCode, undefined); assert.equal(result.outputKind, "missing");
      assert.deepEqual(f.events, ["release"]);
      assert.equal(f.running.trackingState, "retained-uncertain");
    }
  });

  it("retains ownership without retrying an uncertain close", async () => {
    const f = fixture(); let calls = 0;
    f.deps.closeSurface = (surface: string) => { assert.equal(surface, f.running.surface); f.events.push("close"); if (++calls === 1) throw new Error("close failed"); };
    const result = await run(f);
    assert.equal(result.error, "close failed");
    assert.deepEqual(f.events, ["shell", "activity", "question", "close", "release"]);
    assert.equal(f.running.trackingState, "retained-uncertain");
    assert.equal(f.running.retainedReason, "cleanup-failed");
  });
});


describe("durable result publication", () => {
  for (const kind of ["pointer", "target"]) {
    it(`does not block on a FIFO CLI transcript ${kind}`, { skip: process.platform === "win32" }, () => {
      const dir = realpathSync(createTestDir());
      try {
        const sentinel = join(dir, "sentinel"), source = join(dir, "source");
        const fifo = kind === "pointer" ? sentinel + ".transcript" : source;
        execFileSync("mkfifo", [fifo], { timeout: 5000, stdio: "pipe" });
        if (kind === "target") writeFileSync(sentinel + ".transcript", source);
        const script = `
          const { captureCliTranscript } = await import(process.argv[1]);
          process.stdout.write(JSON.stringify(captureCliTranscript(process.argv[2], process.argv[3], "fifo-attempt")));
        `;
        const output = execFileSync(process.execPath, ["--input-type=module", "-e", script,
          new URL("../pi-extension/subagents/runtime.ts", import.meta.url).href, sentinel, join(dir, "session")], {
          timeout: 5000, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
          env: { HOME: dir, PATH: process.env.PATH ?? "", LANG: "C", NO_COLOR: "1" },
        });
        assert.deepEqual(JSON.parse(output), { state: "copy-failed" });
        assert.equal(readdirSync(dir).some(name => name.startsWith(".pending-") || name.includes(".cli-")), false);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  it("publishes a private verified CLI transcript through the watcher with a symlinked parent", async () => {
    const { captureCliTranscript, watchSubagent } = await import("../pi-extension/subagents/runtime.ts");
    const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const dir = realpathSync(createTestDir()), link = join(dir, "alias"), real = join(dir, "real"); mkdirSync(real); symlinkSync(real, link);
    const source = join(dir, "source"), sentinel = join(dir, "sentinel"); writeFileSync(source, "secret", { mode: 0o644 }); chmodSync(source, 0o644); writeFileSync(sentinel + ".transcript", source); writeFileSync(sentinel, "answer");
    const running: any = { id: "a", name: "worker", task: "x", cli: "claude", sentinelFile: sentinel, sessionFile: join(link, "session"), surface: "fake", startTime: 1, interactive: false };
    const signal = new AbortController().signal; let sent = 0;
    try {
      const result = await watchSubagent(running, signal, { getExitProbe: () => null, getModuleAbortSignal: () => signal, pollForExit: async () => ({ exitCode: 0 }), observeRunningSubagent: () => {}, deliverPendingQuestion: () => {}, readScreen: () => "", copyClaudeSession: captureCliTranscript, closeSurface: () => {}, remove: () => {}, release: () => {} });
      const p = publishWatchedResult(running, result, { resumed: false }, () => sent++);
      const transcript: any = readAttemptResult(p.resultRef, running).transcript;
      assert.equal(transcript.path, join(real, "session") + `.cli-${createHash("sha256").update("a").digest("hex")}.jsonl`);
      assert.equal(fs.statSync(transcript.path).mode & 0o777, 0o600); assert.equal(transcript.bytes, 6); assert.equal(transcript.sha256, createHash("sha256").update("secret").digest("hex"));
      writeFileSync(transcript.path, "change");
      assert.throws(() => readAttemptResult(p.resultRef, running), /transcript|digest|artifact/i);
      assert.throws(() => publishWatchedResult(running, result, { resumed: false }, () => sent++), /transcript|artifact/i); assert.equal(sent, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("never exposes copied transcript bytes at insecure mode, including failed publication", async () => {
    const { captureCliTranscript } = await import("../pi-extension/subagents/runtime.ts");
    const dir = realpathSync(createTestDir()), source = join(dir, "source"), sentinel = join(dir, "sentinel"), session = join(dir, "session");
    writeFileSync(source, "secret", { mode: 0o644 }); chmodSync(source, 0o644); writeFileSync(sentinel + ".transcript", source);
    const oldCopy = fs.copyFileSync, oldLink = fs.linkSync, oldWrite = fs.writeSync, oldSync = fs.fsyncSync; let observedInsecure = false, injected = false, wrote = false;
    try {
      fs.copyFileSync = ((a: any, b: any, ...args: any[]) => { const r = (oldCopy as any)(a, b, ...args); if ((fs.statSync(b).mode & 0o777) !== 0o600) observedInsecure = true; return r; }) as typeof fs.copyFileSync;
      fs.writeSync = ((fd: number, ...args: any[]) => { wrote = true; if ((fs.fstatSync(fd).mode & 0o777) !== 0o600) observedInsecure = true; return (oldWrite as any)(fd, ...args); }) as typeof fs.writeSync;
      fs.linkSync = ((a: any, b: any) => { if (String(b).includes(".cli-")) { injected = true; throw Object.assign(new Error("fault"), { code: "EIO" }); } return oldLink(a, b); }) as typeof fs.linkSync; syncBuiltinESMExports();
      assert.equal(captureCliTranscript(sentinel, session, "a").state, "copy-failed"); assert.equal(injected, true); assert.equal(wrote, true); assert.equal(observedInsecure, false);
      fs.linkSync = oldLink; fs.fsyncSync = (() => { throw Object.assign(new Error("fsync fault"), { code: "EIO" }); }) as typeof fs.fsyncSync; syncBuiltinESMExports();
      assert.equal(captureCliTranscript(sentinel, session, "b").state, "copy-failed"); assert.equal(existsSync(sentinel + ".transcript"), true);
      for (const name of readdirSync(dir).filter(n => n.startsWith(".pending-"))) assert.equal(fs.statSync(join(dir, name)).mode & 0o777, 0o600);
    } finally { fs.copyFileSync = oldCopy; fs.linkSync = oldLink; fs.writeSync = oldWrite; fs.fsyncSync = oldSync; syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("retains a stable CLI transcript on overflow and reports failed copy", async () => {
    const { captureCliTranscript } = await import("../pi-extension/subagents/runtime.ts");
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const dir = realpathSync(createTestDir());
    try {
      const sentinel = join(dir, "sentinel"), source = join(dir, "transcript.jsonl"), sessionFile = join(dir, "synthetic.jsonl");
      writeFileSync(source, "transcript"); writeFileSync(sentinel + ".transcript", source);
      const capture = captureCliTranscript(sentinel, sessionFile, "attempt");
      assert.equal(capture.state, "available"); assert.equal(readFileSync(capture.path!, "utf8"), "transcript");
      const conflict = captureCliTranscript(sentinel, sessionFile, "attempt"); assert.equal(conflict.state, "copy-failed");
      const running: any = { id: "attempt", name: "worker", task: "x", cli: "claude", surface: "fake", startTime: 1, sessionFile, interactive: false };
      const result: any = { name: "worker", task: "x", output: "x".repeat(16 * 1024 * 1024 + 1), outputKind: "cli-capture", transcript: capture, summary: "x", exitCode: 0, reportedExitCode: 0, elapsed: 1 };
      let message: any; const p = publishAttemptResult(running, result, { resumed: false }, m => { message = m; });
      assert.equal((readAttemptResult(p.resultRef, running) as any).transcript.path, capture.path);
      assert.ok(message.content.includes(capture.path)); assert.ok(!message.content.includes("original session reference are retained"));
      unlinkSync(sentinel + ".transcript"); assert.equal(captureCliTranscript(sentinel, sessionFile, "next").state, "missing");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects a regular artifact replaced by FIFO during read without blocking", { skip: process.platform === "win32" }, () => {
    const dir = realpathSync(createTestDir());
    try {
      const url = new URL("../pi-extension/subagents/results.ts", import.meta.url).href;
      const script = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { execFileSync } from 'node:child_process';
        import { join } from 'node:path';
        import { publishAttemptResult, readAttemptResult } from ${JSON.stringify(url)};
        const dir=process.env.FIXTURE_DIR;
        const running={id:'race',name:'worker',task:'',surface:'fake',startTime:123,sessionFile:join(dir,'session'),interactive:false};
        const result={name:'worker',task:'',summary:'partial',output:'partial',outputKind:'assistant',exitCode:0,reportedExitCode:0,elapsed:1,assistantAborted:true};
        const p=publishAttemptResult(running,result,{resumed:false},()=>{});
        const original=fs.lstatSync; let replaced=false;
        fs.lstatSync=function(path,...args) { const st=original.call(this,path,...args); if(String(path)===p.resultRef&&!replaced) { replaced=true; fs.unlinkSync(path); execFileSync('/usr/bin/mkfifo',[path],{timeout:3000,env:{PATH:'/usr/bin:/bin',HOME:dir}}); } return st; };
        syncBuiltinESMExports();
        assert.throws(()=>readAttemptResult(p.resultRef,running),/artifact|identity/i);
        assert.equal(replaced,true);
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 5000, killSignal: "SIGKILL", encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: dir, FIXTURE_DIR: dir } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("preserves aborted assistant evidence and accepts an empty task", async () => {
    const { extractAssistantEvidence } = await import("../pi-extension/subagents/runtime.ts");
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const dir = realpathSync(createTestDir());
    try {
      const evidence = extractAssistantEvidence([{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted" } } as any]);
      assert.equal((evidence as any).aborted, true);
      const running: any = { id: "empty", name: "worker", task: "", surface: "fake", startTime: 123, sessionFile: join(dir, "session"), interactive: false };
      let message: any;
      const result: any = { name: "worker", task: "", summary: "partial", output: "partial", outputKind: "assistant", exitCode: 0, reportedExitCode: 0, elapsed: 1, assistantAborted: true };
      const p = publishAttemptResult(running, result, { resumed: false }, m => { message = m; });
      assert.equal(readAttemptResult(p.resultRef, running).outcome, "cancelled");
      assert.equal(message.details.attemptId, "empty");
      assert.equal(message.details.taskDigest, createHash("sha256").update("").digest("hex"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  function fixture() {
    const dir = realpathSync(createTestDir());
    const running: any = { id: "attempt-1", name: "worker", task: "private prompt", surface: "fake", startTime: 123, sessionFile: join(dir, "session.jsonl"), interactive: false };
    const result: any = { name: running.name, task: running.task, summary: "answer", output: "answer", outputKind: "assistant", exitCode: 0, reportedExitCode: 0, elapsed: 1, sessionFile: running.sessionFile };
    return { dir, running, result };
  }

  it("publishes durable structured v2 valid and invalid JSON verification", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { publishAttemptResult, readAttemptResult, captureStructuredResultSnapshot, createStructuredResultProof } = await import("../pi-extension/subagents/results.ts");
    const validator = new StructuredOutputValidator();
    try {
      const prepared = await validator.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      for (const output of ['{"ok":true}', '{invalid', '', '[checkpoint-report 6eed3a64-611c-4c65-a5fd-16bb09f9b11e b5b493a1-05de-44ff-b103-a8dd9e7e1b53]\ncheckpoint assertion']) {
        const f = fixture();
        try {
          writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: output }] } }) + "\n");
          f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
          f.result.output = output;
          const snapshot = captureStructuredResultSnapshot(f.running, 0, 1);
          const proof = await createStructuredResultProof(snapshot, validator);
          const outcome = proof.outcome;
          const p = publishAttemptResult(f.running, f.result, { resumed: false, structured: proof }, () => {});
          const envelope: any = readAttemptResult(p.resultRef, f.running);
          assert.equal(envelope.version, 2);
          assert.equal(envelope.verification.status, outcome.status);
          assert.equal(envelope.verification.schemaDigest, prepared.descriptor.digest);
          assert.equal(envelope.output.sha256, createHash("sha256").update(output).digest("hex"));
          assert.ok(!readFileSync(p.resultRef, "utf8").includes(prepared.descriptor.schema));
          assert.equal(envelope.output.bytes, Buffer.byteLength(output));
          if (output.startsWith("[checkpoint-report ")) { assert.equal(envelope.verification.status, "invalid"); assert.equal(envelope.process.osExit, "unavailable"); assert.equal(envelope.workspace, "unavailable"); assert.equal(envelope.checks, "unavailable"); }
          assert.equal(publishAttemptResult(f.running, f.result, { resumed: false, structured: proof }, () => { throw new Error("duplicate notification"); }).notified, false);
          if (output === "") {
            const original = readFileSync(p.resultRef, "utf8"), forged = JSON.parse(original);
            forged.verification.status = "valid"; forged.verification.reason = null;
            writeFileSync(p.resultRef, JSON.stringify(forged));
            assert.throws(() => readAttemptResult(p.resultRef, f.running), /result|verification/i);
            writeFileSync(p.resultRef, original);
          }
        } finally { rmSync(f.dir, { recursive: true, force: true }); }
      }
    } finally { await validator.dispose(); }
  });

  it("binds structured proof to its captured identity and retains unavailable evidence", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { publishAttemptResult, readAttemptResult, captureStructuredResultSnapshot, createStructuredResultProof } = await import("../pi-extension/subagents/results.ts");
    const v = new StructuredOutputValidator();
    try {
      const prepared = await v.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      for (const scenario of ["cross-attempt", "missing", "unreadable", "overflow", "contract-missing", "contract-corrupt", "validator-unavailable", "validator-throw", "cancelled"]) {
        const f = fixture();
        try {
          const text = scenario === "overflow" ? 'x'.repeat(16 * 1024 * 1024 + 1) : '{"a":1}';
          if (scenario !== "unreadable") writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: scenario === "missing" ? "user" : "assistant", stopReason: "stop", content: [{ type: "text", text }] } }) + "\n");
          f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
          if (scenario === "contract-missing") unlinkSync(f.running.sessionFile + ".structured-output.json");
          if (scenario === "contract-corrupt") writeFileSync(f.running.sessionFile + ".structured-output.json", "{");
          const snapshot = captureStructuredResultSnapshot(f.running, 0, 1);
          const unavailableValidator = new StructuredOutputValidator();
          await unavailableValidator.dispose();
          const validator = scenario === "validator-throw" ? { validate: async () => { throw new Error("private error"); } } : scenario === "validator-unavailable" ? unavailableValidator : v;
          const proof = await createStructuredResultProof(snapshot, validator as any, scenario === "cancelled" ? { signal: AbortSignal.abort() } : {});
          if (scenario === "cross-attempt") {
            for (const changed of [{ id: "other" }, { startTime: 124 }, { task: "different" }, { sessionFile: join(f.dir, "other") }, { structuredOutput: { version: 1, digest: "a".repeat(64) } }]) {
              const other = { ...f.running, ...changed };
              assert.throws(() => publishAttemptResult(other, { ...f.result, task: other.task, sessionFile: other.sessionFile }, { resumed: false, structured: proof }, () => {}), /identity|binding|proof/i);
            }
          } else {
            const p = publishAttemptResult(f.running, f.result, { resumed: false, structured: proof }, () => {});
            const e: any = readAttemptResult(p.resultRef, f.running);
            assert.equal(e.verification.status, scenario === "cancelled" ? "cancelled" : "unavailable");
            assert.equal(e.verification.reason, ({ missing: "evidence-unavailable", unreadable: "evidence-unavailable", overflow: "output-size", "contract-missing": "contract-unavailable", "contract-corrupt": "contract-unavailable", "validator-unavailable": "disposed", "validator-throw": "validator-failed", cancelled: "aborted" } as any)[scenario]);
            assert.equal(e.output.state, scenario === "overflow" ? "overflow" : ["cancelled", "contract-missing", "contract-corrupt", "validator-unavailable", "validator-throw"].includes(scenario) ? "available" : "missing");
          }
        } finally { rmSync(f.dir, { recursive: true, force: true }); }
      }
    } finally { await v.dispose(); }
  });

  it("suppresses a superseded structured job after validation and admits an overlapping same-binding replacement", async () => {
    const { StructuredOutputValidator } = await import('../pi-extension/subagents/structured-output.ts');
    const { persistStructuredContract } = await import('../pi-extension/subagents/structured-output-contract.ts');
    const { createStructuredResultPublicationOwner, readAttemptResult } = await import('../pi-extension/subagents/results.ts');
    const { createLiveSubagentRuntime } = await import('../pi-extension/subagents/live-runtime.ts');
    const f = fixture(), prep = new StructuredOutputValidator(), runtime = createLiveSubagentRuntime({ send: () => {}, backendLabel: () => null });
    const pending: Array<(v: any) => void> = []; let sent = 0;
    const owner = createStructuredResultPublicationOwner({ validator: { validate: () => new Promise(resolve => pending.push(resolve)), dispose: async () => {} } as any, send: () => { sent++; }, diagnose: () => {} });
    try {
      const prepared = await prep.prepare('{"type":"object"}'); if (prepared.status !== 'valid') throw Error('schema preparation failed');
      writeFileSync(f.running.sessionFile, JSON.stringify({ type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '{}' }] } }) + '\n');
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      runtime.register(f.running); const old = runtime.trackWatcher(f.running); runtime.remove(f.running.id);
      const oldOptions: any = { resumed: false, entryCountBefore: 0, ownership: { identity: f.running, admit: () => old.admit(true) } };
      const first = owner.publish(f.running, f.result, oldOptions);
      assert.equal(owner.publish(f.running, f.result, oldOptions), first, 'same owner deduplicates');
      const replacement = { ...f.running }, replacementResult = { ...f.result, summary: 'replacement' };
      runtime.register(replacement); const current = runtime.trackWatcher(replacement);
      const second = owner.publish(replacement, replacementResult, { resumed: false, entryCountBefore: 0, ownership: { identity: replacement, admit: () => current.admit(true) } } as any);
      assert.notEqual(second, first, 'same-binding replacement owns a separate job'); assert.equal(pending.length, 2);
      runtime.remove(replacement.id); pending[0]({ status: 'valid' });
      await assert.rejects(first, /superseded/i); old.dispose();
      assert.equal(existsSync(f.running.sessionFile + '.results'), false); assert.equal(sent, 0);
      pending[1]({ status: 'valid' }); const published = await second; current.dispose();
      assert.equal(readAttemptResult(published.resultRef, replacement).summary, '{}'); assert.equal(sent, 1);
    } finally { await owner.close(); await prep.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("owns structured publication jobs and suppresses intent after parent shutdown", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { createStructuredResultPublicationOwner, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), preparer = new StructuredOutputValidator();
    try {
      const prepared = await preparer.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"a":1}' }] } }) + "\n");
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      let finish!: (v: any) => void, signal!: AbortSignal, calls = 0, sends = 0, disposals = 0;
      const validator: any = { validate: (_d: any, _s: any, o: any) => { calls++; signal = o.signal; return new Promise(resolve => { finish = resolve; }); }, dispose: async () => { disposals++; } };
      const owner = createStructuredResultPublicationOwner({ validator, send: () => { sends++; }, diagnose: () => {} });
      const one = owner.publish(f.running, f.result, { resumed: false, entryCountBefore: 0 });
      const two = owner.publish(f.running, f.result, { resumed: false, entryCountBefore: 0 });
      assert.equal(calls, 1);
      await owner.close();
      const [a, b] = await Promise.all([one, two]);
      assert.equal(signal.aborted, true); assert.equal(disposals, 1); assert.equal(sends, 0);
      assert.equal(a.resultRef, b.resultRef);
      assert.equal((readAttemptResult(a.resultRef, f.running).verification as any).status, "cancelled");
      assert.equal(existsSync(a.resultRef.replace(/result\.json$/, "notification.json")), false);
      let newSends = 0;
      const nextOwner = createStructuredResultPublicationOwner({ send: () => { newSends++; }, diagnose: () => {} });
      try {
        const next = { ...f.running, id: "new-parent-attempt" };
        const delivered = await nextOwner.publish(next, f.result, { resumed: false, entryCountBefore: 0 });
        assert.equal(delivered.notified, true); assert.equal(newSends, 1);
        finish({ status: "valid" });
        await Promise.resolve(); assert.equal(sends, 0); assert.equal(newSends, 1);
      } finally { await nextOwner.close(); }
    } finally { await preparer.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("records uncertain validator cleanup rather than claiming confirmed cancellation", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { createStructuredResultPublicationOwner, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), prep = new StructuredOutputValidator();
    try {
      const prepared = await prep.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"a":1}' }] } }) + "\n");
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      let diagnostics = 0, sends = 0;
      const validator: any = { validate: () => new Promise(() => {}), dispose: async () => { throw new Error("private cleanup error"); } };
      const owner = createStructuredResultPublicationOwner({ validator, send: () => { sends++; }, diagnose: () => { diagnostics++; } });
      const pending = owner.publish(f.running, f.result, { resumed: false, entryCountBefore: 0 });
      await owner.close();
      const p = await pending, e: any = readAttemptResult(p.resultRef, f.running);
      assert.equal(e.verification.status, "unavailable"); assert.equal(e.verification.reason, "cleanup-uncertain");
      assert.equal(sends, 0); assert.equal(diagnostics, 1);
      assert.equal(existsSync(p.resultRef.replace(/result\.json$/, "notification.json")), false);
    } finally { await prep.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("bounds a stuck validator disposal and retains an inspectable unavailable result", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { createStructuredResultPublicationOwner, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), prep = new StructuredOutputValidator();
    try {
      const prepared = await prep.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{}' }] } }) + "\n");
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      let diagnosed = 0;
      const owner = createStructuredResultPublicationOwner({ validator: { validate: () => new Promise(() => {}), dispose: () => new Promise(() => {}) } as any, send: () => { throw new Error("unexpected send"); }, diagnose: () => { diagnosed++; } });
      const job = owner.publish(f.running, f.result, { resumed: false, entryCountBefore: 0 });
      await owner.close();
      const p = await job, e: any = readAttemptResult(p.resultRef, f.running);
      assert.equal(e.verification.reason, "cleanup-uncertain"); assert.equal(diagnosed, 1);
      assert.equal(existsSync(p.resultRef.replace(/result\.json$/, "notification.json")), false);
    } finally { await prep.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("does not fall back when the structured attempt start boundary is missing", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { createStructuredResultPublicationOwner, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), prep = new StructuredOutputValidator();
    const owner = createStructuredResultPublicationOwner({ send: () => {}, diagnose: () => {} });
    try {
      const prepared = await prep.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{}' }] } }) + "\n");
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      const p = await owner.publish(f.running, f.result, { resumed: true });
      const e: any = readAttemptResult(p.resultRef, f.running);
      assert.equal(e.verification.reason, "evidence-unavailable"); assert.equal(e.output.state, "missing");
    } finally { await owner.close(); await prep.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("validates the captured boundary independently of the expired foreground signal", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { createStructuredResultPublicationOwner, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), core = new StructuredOutputValidator();
    let finish!: (value: any) => void, captured = "", sends = 0;
    const validator: any = { validate: (_d: any, text: string) => { captured = text; return new Promise(resolve => { finish = resolve; }); }, dispose: () => core.dispose() };
    const owner = createStructuredResultPublicationOwner({ validator, send: () => { sends++; }, diagnose: () => {} });
    try {
      const prepared = await core.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      const line = (text: string) => JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } }) + "\n";
      writeFileSync(f.running.sessionFile, line('{"old":1}'));
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      const foreground = new AbortController(); foreground.abort();
      const pending = owner.publish(f.running, f.result, { resumed: true, entryCountBefore: 0 });
      assert.equal(captured, '{"old":1}');
      writeFileSync(f.running.sessionFile, line('{"old":1}') + line('{"later":2}'));
      finish(await core.validate(prepared.descriptor, captured));
      const p = await pending, e: any = readAttemptResult(p.resultRef, f.running);
      assert.equal(e.verification.status, "valid"); assert.equal(e.verification.end, 1);
      assert.equal(readFileSync(e.output.path, "utf8"), '{"old":1}'); assert.equal(sends, 1);
    } finally { await owner.close(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("keeps structured watcher, publication, and notification failures separate", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { createStructuredResultPublicationOwner, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const prep = new StructuredOutputValidator();
    try {
      const prepared = await prep.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      for (const scenario of ["watch", "publish", "send"]) {
        const f = fixture(); let sends = 0;
        const owner = createStructuredResultPublicationOwner({ send: () => { sends++; if (scenario === "send") throw new Error("private transport"); }, diagnose: () => {} });
        try {
          writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"ok":true}' }] } }) + "\n");
          f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
          if (scenario === "publish") { mkdirSync(f.running.sessionFile + ".results", { mode: 0o755 }); }
          const result = scenario === "watch" ? { ...f.result, error: "watcher failed", exitCode: 1, reportedExitCode: 1 } : f.result;
          if (scenario === "watch") {
            const p = await owner.publish(f.running, result, { resumed: false, entryCountBefore: 0 });
            const e: any = readAttemptResult(p.resultRef, f.running);
            assert.equal(e.outcome, "failed"); assert.equal(e.verification.status, "valid"); assert.equal(sends, 1);
          } else {
            await assert.rejects(owner.publish(f.running, result, { resumed: false, entryCountBefore: 0 }), scenario === "send" ? /uncertain/ : /artifact|permission|owner/i);
            if (scenario === "send") {
              const p = await owner.publish(f.running, result, { resumed: false, entryCountBefore: 0 });
              assert.equal(p.notified, false); assert.equal(sends, 1);
            } else assert.equal(sends, 0);
          }
        } finally { await owner.close(); rmSync(f.dir, { recursive: true, force: true }); }
      }
    } finally { await prep.dispose(); }
  });

  it("rejects tampered structured v2 records and preserves notification uncertainty", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { publishAttemptResult, readAttemptResult, captureStructuredResultSnapshot, createStructuredResultProof } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), v = new StructuredOutputValidator();
    try {
      const prepared = await v.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"a":1}' }] } }) + "\n");
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      const proof = await createStructuredResultProof(captureStructuredResultSnapshot(f.running, 0, 1), v);
      let sent = 0;
      assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false, structured: proof }, () => { sent++; throw new Error("transport"); }), /uncertain/);
      const p = publishAttemptResult(f.running, f.result, { resumed: false, structured: proof }, () => { sent++; });
      assert.equal(sent, 1); assert.equal(p.notified, false);
      const original = readFileSync(p.resultRef, "utf8");
      const record = JSON.parse(original);
      const changes = [
        (e: any) => { e.version = 3; },
        (e: any) => { e.version = 1; },
        (e: any) => { e.extra = true; },
        (e: any) => { e.verification.reason = "unknown"; },
        (e: any) => { e.verification.status = "mystery"; },
        (e: any) => { e.verification.status = "unavailable"; e.verification.reason = "evidence-unavailable"; },
        (e: any) => { e.verification.status = "unavailable"; e.verification.reason = "output-size"; },
        (e: any) => { e.verification.status = "invalid"; e.verification.reason = "descriptor-invalid"; },
        (e: any) => { e.verification.contract = "unavailable"; },
        (e: any) => { e.verification.extra = true; },
        (e: any) => { e.verification.schemaDigest = "a".repeat(64); },
        (e: any) => { e.verification.input.sha256 = "a".repeat(64); },
        (e: any) => { e.verification.input.bytes++; },
        (e: any) => { e.verification.end = -1; },
        (e: any) => { e.binding.id = "other"; },
        (e: any) => { e.binding.runner = "claude"; },
      ];
      for (const change of changes) {
        const altered = structuredClone(record); change(altered);
        writeFileSync(p.resultRef, JSON.stringify(altered));
        assert.throws(() => readAttemptResult(p.resultRef, f.running), /result|structured|output/i);
      }
      const cliRecord = structuredClone(record); cliRecord.binding.runner = "claude";
      writeFileSync(p.resultRef, JSON.stringify(cliRecord));
      assert.throws(() => readAttemptResult(p.resultRef, { ...f.running, cli: "claude" }), /result|structured/i);
      writeFileSync(p.resultRef, original);
      const contractPath = f.running.sessionFile + ".structured-output.json", contractBytes = readFileSync(contractPath);
      writeFileSync(contractPath, "broken");
      assert.throws(() => readAttemptResult(p.resultRef, f.running), /structured|contract/i);
      writeFileSync(contractPath, contractBytes);
      writeFileSync(f.running.sessionFile, JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"b":2}' }] } }) + "\n");
      const conflicting = await createStructuredResultProof(captureStructuredResultSnapshot(f.running, 0, 1), v);
      assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false, structured: conflicting }, () => {}), /conflict/i);
      writeFileSync(record.output.path, "wrong");
      assert.throws(() => readAttemptResult(p.resultRef, f.running), /output|artifact/i);
      assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false, structured: proof }, () => {}), /partial|invalid/i);
      const failed = { ...f.running, id: "failed-process" };
      const failedProof = await createStructuredResultProof(captureStructuredResultSnapshot(failed, 0, 1), v);
      const fp = publishAttemptResult(failed, { ...f.result, exitCode: 1, reportedExitCode: 1 }, { resumed: false, structured: failedProof }, () => {});
      const fe: any = readAttemptResult(fp.resultRef, failed);
      assert.equal(fe.outcome, "failed"); assert.equal(fe.verification.status, "valid"); assert.equal(fe.checks, "unavailable");
      unlinkSync(fp.resultRef);
      assert.throws(() => publishAttemptResult(failed, { ...f.result, exitCode: 1, reportedExitCode: 1 }, { resumed: false, structured: failedProof }, () => {}), /partial|invalid/i);
    } finally { await v.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("refuses to publish an unverified structured attempt as a legacy result", async () => {
    const { StructuredOutputValidator } = await import("../pi-extension/subagents/structured-output.ts");
    const { persistStructuredContract } = await import("../pi-extension/subagents/structured-output-contract.ts");
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), validator = new StructuredOutputValidator();
    try {
      const prepared = await validator.prepare('{"type":"object"}');
      if (prepared.status !== "valid") throw new Error("schema preparation failed");
      f.running.structuredOutput = persistStructuredContract(f.running.sessionFile, prepared.descriptor);
      let notifications = 0;
      assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false }, () => { notifications++; }), /structured|verification/i);
      assert.equal(notifications, 0);
      assert.equal(existsSync(f.running.sessionFile + ".results"), false);
      const { structuredOutput, ...legacy } = f.running;
      const published = publishAttemptResult(legacy, f.result, { resumed: false }, () => {});
      assert.throws(() => readAttemptResult(published.resultRef, f.running), /structured|verification/i);
    } finally { await validator.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("publishes bounded unicode output before one notification and validates deduplication", async () => {
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    try {
      f.result.output = "🙂".repeat(10000); f.result.summary = f.result.output;
      const sent: any[] = [];
      const publish = () => publishAttemptResult(f.running, f.result, { resumed: false }, (message: any) => {
        const envelope = readAttemptResult(message.details.resultRef, f.running);
        assert.equal(readFileSync(envelope.output.path, "utf8"), f.result.output);
        sent.push(message);
      });
      const first = publish(); const second = publish();
      assert.equal(first.notified, true); assert.equal(second.notified, false); assert.equal(sent.length, 1);
      assert.ok(Buffer.byteLength(sent[0].content) < 16384);
      assert.ok(!JSON.stringify(sent[0].details).includes(f.result.output));
      assert.ok(!readFileSync(first.resultRef, "utf8").includes(f.running.task));
      assert.ok(Buffer.byteLength(readAttemptResult(first.resultRef, f.running).summary) <= 8192);
      assert.throws(() => publishAttemptResult(f.running, { ...f.result, output: "changed" }, { resumed: false }, () => {}), /conflict/i);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("retains honest overflow, failure, cancellation and missing evidence", async () => {
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    try {
      for (const [n, result, outcome, state] of [
        [1, { output: "x".repeat(16 * 1024 * 1024 + 1), outputKind: "assistant" }, "complete", "overflow"],
        [2, { output: undefined, outputKind: "missing", summary: "no output" }, "unknown", "missing"],
        [3, { error: "cancelled", output: undefined, outputKind: "missing" }, "cancelled", "missing"],
        [4, { errorMessage: "secret provider error", output: "answer", outputKind: "assistant" }, "failed", "available"],
      ] as any[]) {
        const running = { ...f.running, id: `attempt-${n}` };
        let message: any;
        const p = publishAttemptResult(running, { ...f.result, ...result }, { resumed: true }, (m: any) => { message = m; });
        const envelope = readAttemptResult(p.resultRef, running);
        assert.equal(envelope.outcome, outcome); assert.equal(envelope.output.state, state);
        assert.equal(envelope.verification, "unavailable");
        assert.ok(!JSON.stringify(message).includes("secret provider error"));
        assert.ok(!message.content.includes("<your follow-up>"));
        if (state === "overflow") assert.equal(envelope.output.path, undefined);
      }
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("does not retry a thrown notification or accept altered and partial artifacts", async () => {
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    try {
      let calls = 0;
      assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false }, () => { calls++; throw new Error("secret"); }), /notification/i);
      const p = publishAttemptResult(f.running, f.result, { resumed: false }, () => { calls++; });
      assert.equal(calls, 1); assert.equal(p.notified, false);
      const envelope = readAttemptResult(p.resultRef, f.running);
      assert.equal(envelope.outcome, "complete");
      writeFileSync(envelope.output.path, "corrupt");
      assert.throws(() => readAttemptResult(p.resultRef, f.running), /output|artifact/i);
      assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false }, () => {}), /output|artifact/i);
      const other = { ...f.running, id: "partial" };
      let ref = "";
      const otherResult = publishAttemptResult(other, f.result, { resumed: false }, (m: any) => { ref = m.details.resultRef; });
      unlinkSync(otherResult.resultRef);
      assert.throws(() => publishAttemptResult(other, f.result, { resumed: false }, () => {}), /partial|envelope/i);
      assert.ok(ref);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("shares initial and resumed publication without carrying forward a stale response", async () => {
    const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    try {
      f.running.sessionFile = createSessionFile(f.dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      f.result.sessionFile = f.running.sessionFile;
      const boundary = countSessionEntryLines(f.running.sessionFile);
      const initial = publishWatchedResult(f.running, f.result, { resumed: false }, () => {});
      assert.equal(readAttemptResult(initial.resultRef, f.running).output.state, "available");
      const resumed = { ...f.running, id: "resumed" };
      let message: any;
      const p = publishWatchedResult(resumed, { ...f.result, output: "stale prior response" }, { resumed: true, entryCountBefore: boundary, sessionId: "sess-001" }, m => { message = m; });
      const e = readAttemptResult(p.resultRef, resumed);
      assert.equal(e.outcome, "unknown"); assert.equal(e.output.state, "missing");
      assert.ok(!message.content.includes("stale prior response")); assert.equal(message.details.sessionId, "sess-001");
      appendFileSync(f.running.sessionFile, JSON.stringify(ASSISTANT_MSG_2) + "\n");
      const next = { ...f.running, id: "resumed-next" };
      const q = publishWatchedResult(next, f.result, { resumed: true, entryCountBefore: boundary }, () => {});
      const fresh = readAttemptResult(q.resultRef, next);
      assert.equal(readFileSync(fresh.output.path!, "utf8"), "Updated plan with details.");
      assert.notEqual(q.resultRef, initial.resultRef);
      assert.throws(() => publishWatchedResult(next, f.result, { resumed: true, entryCountBefore: -1 }, () => {}), /boundary/);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("distinguishes session provider-error fallback and watcher cancellation from output", async () => {
    const { publishWatchedResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    try {
      const errorEntry = { type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "secret token" } };
      f.running.sessionFile = createSessionFile(f.dir, [SESSION_HEADER, ASSISTANT_MSG, errorEntry]);
      f.result.sessionFile = f.running.sessionFile;
      let message: any;
      const p = publishWatchedResult(f.running, f.result, { resumed: true, entryCountBefore: 2 }, m => { message = m; });
      const e = readAttemptResult(p.resultRef, f.running);
      assert.equal(e.outcome, "failed"); assert.equal(e.output.state, "missing"); assert.ok(!message.content.includes("secret token"));
      const cancelled = { ...f.running, id: "cancel" };
      const c = publishWatchedResult(cancelled, { ...f.result, error: "cancelled", reportedExitCode: undefined }, { resumed: true, entryCountBefore: 1 }, () => {});
      const ce = readAttemptResult(c.resultRef, cancelled);
      assert.equal(ce.outcome, "cancelled"); assert.equal(ce.output.state, "missing"); assert.equal(ce.process.reportedExitCode, null); assert.equal(ce.process.osExit, "unavailable");
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("rejects conflicting identity, missing output, corrupt schema, and unsafe roots", async () => {
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    try {
      const p = publishAttemptResult(f.running, f.result, { resumed: false }, () => {});
      assert.throws(() => publishAttemptResult({ ...f.running, task: "different" }, { ...f.result, task: "different" }, { resumed: false }, () => {}), /partial|identity/i);
      const e = readAttemptResult(p.resultRef, f.running);
      unlinkSync(e.output.path!);
      assert.throws(() => readAttemptResult(p.resultRef, f.running), /ENOENT|output/i);
      writeFileSync(e.output.path!, "answer", { mode: 0o600 });
      const parsed = JSON.parse(readFileSync(p.resultRef, "utf8")); parsed.version = 99;
      writeFileSync(p.resultRef, JSON.stringify(parsed));
      assert.throws(() => readAttemptResult(p.resultRef, f.running), /schema/i);
      const g = fixture();
      try {
        symlinkSync(g.dir, `${g.running.sessionFile}.results`);
        assert.throws(() => publishAttemptResult(g.running, g.result, { resumed: false }, () => {}), /symlink|artifact/i);
      } finally { rmSync(g.dir, { recursive: true, force: true }); }
      const h = fixture();
      try {
        mkdirSync(`${h.running.sessionFile}.results`, { mode: 0o700 });
        assert.throws(() => publishAttemptResult(h.running, h.result, { resumed: false }, () => {}), /ENOENT/);
      } finally { rmSync(h.dir, { recursive: true, force: true }); }
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("retains failed fsync and publication states without notifying or adopting them", async () => {
    const { publishAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const originalWrite = fs.writeFileSync, originalSync = fs.fsyncSync, originalLink = fs.linkSync;
    for (const faultAt of ["output-sync", "envelope-sync", "output-link", "envelope-link", "intent-sync"]) {
      const f = fixture(); let calls = 0, injected = false; const labels = new Map<number, string>();
      try {
        fs.writeFileSync = ((fd: any, data: any, ...rest: any[]) => {
          if (typeof fd === "number") { const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data); labels.set(fd, text === "answer" ? "output" : text.includes('"binding"') ? "envelope" : text.includes('"resultDigest"') ? "intent" : "other"); }
          return (originalWrite as any)(fd, data, ...rest);
        }) as typeof fs.writeFileSync;
        fs.fsyncSync = ((fd: number) => { if (!injected && `${labels.get(fd)}-sync` === faultAt) { injected = true; throw Object.assign(new Error("injected fsync"), { code: "EIO" }); } return originalSync(fd); }) as typeof fs.fsyncSync;
        fs.linkSync = ((a: any, b: any) => { if (!injected && ((String(b).endsWith("/output.txt") && faultAt === "output-link") || (String(b).endsWith("/result.json") && faultAt === "envelope-link"))) { injected = true; throw Object.assign(new Error("injected link"), { code: "EIO" }); } return originalLink(a, b); }) as typeof fs.linkSync;
        syncBuiltinESMExports();
        assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false }, () => calls++), /injected/);
        assert.equal(injected, true); assert.equal(calls, 0);
        fs.writeFileSync = originalWrite; fs.fsyncSync = originalSync; fs.linkSync = originalLink; syncBuiltinESMExports();
        assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false }, () => calls++), /partial|intent/i);
        assert.equal(calls, 0);
      } finally { fs.writeFileSync = originalWrite; fs.fsyncSync = originalSync; fs.linkSync = originalLink; syncBuiltinESMExports(); rmSync(f.dir, { recursive: true, force: true }); }
    }
  });

  it("does not resend if syncing an already-published intent fails", async () => {
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture(), originalUnlink = fs.unlinkSync, originalSync = fs.fsyncSync;
    let armed = false, injected = false, calls = 0;
    try {
      fs.unlinkSync = ((path: any) => { const r = originalUnlink(path); if (String(path).includes(".pending-")) armed = true; return r; }) as typeof fs.unlinkSync;
      let publishes = 0;
      fs.fsyncSync = ((fd: number) => { if (armed) { armed = false; if (++publishes === 4) { injected = true; throw Object.assign(new Error("injected directory fsync"), { code: "EIO" }); } } return originalSync(fd); }) as typeof fs.fsyncSync;
      syncBuiltinESMExports();
      assert.throws(() => publishAttemptResult(f.running, f.result, { resumed: false }, () => calls++), /injected/);
      assert.equal(injected, true); assert.equal(calls, 0);
      fs.unlinkSync = originalUnlink; fs.fsyncSync = originalSync; syncBuiltinESMExports();
      const p = publishAttemptResult(f.running, f.result, { resumed: false }, () => calls++);
      assert.equal(p.notified, false); assert.equal(calls, 0); assert.equal(readAttemptResult(p.resultRef, f.running).outcome, "complete");
    } finally { fs.unlinkSync = originalUnlink; fs.fsyncSync = originalSync; syncBuiltinESMExports(); rmSync(f.dir, { recursive: true, force: true }); }
  });

  it("rejects symlinks and insecure artifact permissions", async () => {
    const { publishAttemptResult, readAttemptResult } = await import("../pi-extension/subagents/results.ts");
    const f = fixture();
    try {
      const p = publishAttemptResult(f.running, f.result, { resumed: false }, () => {});
      const envelope = readAttemptResult(p.resultRef, f.running);
      chmodSync(envelope.output.path, 0o644);
      assert.throws(() => readAttemptResult(p.resultRef, f.running), /permission|mode/i);
      chmodSync(envelope.output.path, 0o600);
      unlinkSync(envelope.output.path); symlinkSync(f.running.sessionFile, envelope.output.path);
      assert.throws(() => readAttemptResult(p.resultRef, f.running), /symlink|artifact|open/i);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
});

describe("native abort request", () => {
  it("rejects FIFO, hardlink and records that grow past the bounded read", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() {}, onError() {}, intervalMs: 10000 });
    const manifest = join(`${sessionFile}.native-messaging`, "current.json"), originalStat = fs.fstatSync;
    try {
      const saved = readFileSync(manifest); unlinkSync(manifest); execFileSync("mkfifo", [manifest]); chmodSync(manifest, 0o600);
      await assert.rejects(sendNativeAbortRequest({ sessionFile, attempt: "a" }), /unsafe/i);
      unlinkSync(manifest); writeFileSync(manifest, saved, { mode: 0o600 });
      const alias = join(dir, "alias"); linkSync(manifest, alias);
      await assert.rejects(sendNativeAbortRequest({ sessionFile, attempt: "a" }), /unsafe/i); unlinkSync(alias);
      appendFileSync(manifest, " ".repeat(41 * 1024));
      fs.fstatSync = ((fd: any, ...args: any[]) => { const st = originalStat(fd, ...args); return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 1 }); }) as typeof fs.fstatSync; syncBuiltinESMExports();
      await assert.rejects(sendNativeAbortRequest({ sessionFile, attempt: "a" }), /size limit/i);
    } finally { fs.fstatSync = originalStat; syncBuiltinESMExports(); receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects idle, unsupported, stale-turn and cancelled requests without invocation", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let calls = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { calls++; }, onError() {}, intervalMs: 10000 });
    try {
      await assert.rejects(sendNativeAbortRequest({ sessionFile, attempt: "a" }), /idle|stale/i);
      const controller = new AbortController(); controller.abort();
      await assert.rejects(sendNativeAbortRequest({ sessionFile, attempt: "a", signal: controller.signal }), /before publication/i);
      receiver.setAbortActive(true);
      const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", timeoutMs: 1000 });
      receiver.setAbortActive(false); receiver.setAbortActive(true);
      await receiver.scan(); await assert.rejects(pending, /idle|stale/i);
      assert.equal(calls, 0);
      const manifestPath = join(`${sessionFile}.native-messaging`, "current.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); manifest.capabilities = []; writeFileSync(manifestPath, JSON.stringify(manifest));
      await assert.rejects(sendNativeAbortRequest({ sessionFile, attempt: "a" }), /support/i);
      assert.equal(calls, 0);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("stops its owned timer and leaves published requests uncertain on shutdown", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let calls = 0, errors = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { calls++; }, onError() { errors++; }, intervalMs: 1 });
    try {
      receiver.setAbortActive(true);
      const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", timeoutMs: 35 });
      receiver.stop();
      await assert.rejects(pending, /timed out.*uncertain/i);
      await receiver.scan(); assert.equal(calls, 0); assert.equal(errors, 0);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects misplaced and malformed v3 fields in each durable role", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const role of ["envelope", "intent", "claim", "receipt"] as const) {
      const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let calls = 0;
      const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { calls++; }, onError() {}, intervalMs: 10000 });
      const cancel = new AbortController(); let settled: Promise<unknown> | undefined;
      try {
        receiver.setAbortActive(true); const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", signal: cancel.signal, timeoutMs: 300 }); settled = pending.catch(() => undefined);
        const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8")), store = join(root, manifest.incarnation), slot = join(store, "0");
        const envelope = JSON.parse(readFileSync(join(slot, "envelope.json"), "utf8"));
        if (role !== "envelope") await receiver.scan();
        const path = role === "intent" ? join(root, `id-${envelope.id}.json`) : join(slot, `${role}.json`);
        const record = JSON.parse(readFileSync(path, "utf8"));
        Object.assign(record, role === "envelope" ? { state: "bogus", status: "abort-invoked", reason: { injected: true } } : role === "receipt" ? { reason: { injected: true } } : { status: "abort-invoked" });
        writeFileSync(path, JSON.stringify(record));
        if (role !== "envelope") { mkdirSync(join(store, "1"), { mode: 0o700 }); writeFileSync(join(store, "1", "envelope.json"), JSON.stringify(envelope), { mode: 0o600 }); }
        await assert.rejects(receiver.scan(), /malformed|conflicting/i);
        assert.equal(calls, role === "envelope" ? 0 : 1, `${role} must not dispatch or replay`);
        if (role === "envelope") assert.equal(existsSync(join(slot, "claim.json")), false);
        else assert.equal(existsSync(join(store, "1", "claim.json")), false);
      } finally { cancel.abort(); await settled; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("classifies manifest validation failures before SDK invocation", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const failure of ["EACCES", "EIO", "malformed"]) {
      const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let calls = 0; const errors: Error[] = [];
      const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { calls++; }, onError(e) { errors.push(e); }, intervalMs: 10000, readAbortManifest() {
        if (failure === "malformed") return { version: 99 };
        throw Object.assign(new Error("private detail"), { code: failure });
      } });
      try {
        receiver.setAbortActive(true); const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", timeoutMs: 300 });
        await receiver.scan();
        await assert.rejects(pending, (e: Error) => /receiver validation failed.*SDK not invoked/.test(e.message) && !e.message.includes("private detail") && (failure === "malformed" || e.message.includes(failure)));
        assert.equal(calls, 0); assert.equal(errors[0]?.message, "Native receiver validation failed");
        assert.ok(errors[0]?.cause instanceof Error); await receiver.scan(); assert.equal(calls, 0);
      } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("does not downgrade malformed control envelopes or retry after a deadline", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let calls = 0, messages = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() { messages++; }, abortRequest() { calls++; }, onError() {}, intervalMs: 10000 });
    try {
      receiver.setAbortActive(true);
      const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", timeoutMs: 25 });
      await assert.rejects(pending, /timed out.*uncertain/i);
      const manifest = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, "current.json"), "utf8"));
      const path = join(`${sessionFile}.native-messaging`, manifest.incarnation, "0", "envelope.json");
      const envelope = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...envelope, version: 1, kind: undefined, message: "not control" }));
      await assert.rejects(receiver.scan(), /malformed/i); assert.equal(calls, 0); assert.equal(messages, 0);
      writeFileSync(path, JSON.stringify(envelope)); await receiver.scan(); await receiver.scan();
      assert.equal(calls, 1);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("reports post-publication cancellation as uncertain rather than revoking the request", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), cancel = new AbortController(); let calls = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { calls++; }, onError() {}, intervalMs: 10000 });
    try {
      receiver.setAbortActive(true);
      const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", signal: cancel.signal });
      cancel.abort(); await assert.rejects(pending, /uncertain.*not revoked/i);
      assert.equal(getEventListeners(cancel.signal, "abort").length, 0);
      await receiver.scan(); assert.equal(calls, 1);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not reinvoke a repeated identity across slots or receiver replacement", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), root = `${sessionFile}.native-messaging`; let calls = 0;
    const make = () => startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { calls++; }, onError() {}, intervalMs: 10000 });
    const first = make(); let second: ReturnType<typeof make> | undefined;
    try {
      first.setAbortActive(true);
      const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", timeoutMs: 1000 });
      await first.scan(); await pending;
      const manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const envelope = JSON.parse(readFileSync(join(root, manifest.incarnation, "0", "envelope.json"), "utf8"));
      const duplicate = join(root, manifest.incarnation, "1"); mkdirSync(duplicate, { mode: 0o700 }); writeFileSync(join(duplicate, "envelope.json"), JSON.stringify(envelope), { mode: 0o600 });
      await first.scan(); assert.equal(calls, 1); first.stop();
      second = make(); second.setAbortActive(true);
      const newer = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const slot = join(root, newer.incarnation, "0"); mkdirSync(slot, { mode: 0o700 });
      writeFileSync(join(slot, "envelope.json"), JSON.stringify({ ...envelope, incarnation: newer.incarnation, turn: newer.abortTurn }), { mode: 0o600 });
      await assert.rejects(second.scan(), /conflicting/i); assert.equal(calls, 1);
    } finally { first.stop(); second?.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not replay after a receipt write failure", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), cancel = new AbortController(); let calls = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { calls++; }, onError() {}, intervalMs: 10000 });
    const original = fs.linkSync; let pending: Promise<any> | undefined;
    try {
      receiver.setAbortActive(true);
      pending = sendNativeAbortRequest({ sessionFile, attempt: "a", signal: cancel.signal }).catch((e: Error) => e);
      fs.linkSync = ((a: any, b: any) => { if (String(b).endsWith("receipt.json")) throw Object.assign(new Error("injected"), { code: "EIO" }); return original(a, b); }) as typeof fs.linkSync; syncBuiltinESMExports();
      await assert.rejects(receiver.scan(), /injected/); assert.equal(calls, 1);
      fs.linkSync = original; syncBuiltinESMExports();
      await receiver.scan(); assert.equal(calls, 1);
      cancel.abort(); assert.match((await pending).message, /uncertain/i);
    } finally { fs.linkSync = original; syncBuiltinESMExports(); cancel.abort(); await pending; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("invokes the receiver callback once and returns an invocation-only receipt", async () => {
    const { startNativeReceiver, sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    let invoked = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, abortRequest() { invoked++; }, onError() {}, intervalMs: 10000 });
    try {
      receiver.setAbortActive(true);
      const pending = sendNativeAbortRequest({ sessionFile, attempt: "a", timeoutMs: 1000 });
      await receiver.scan();
      const receipt = await pending;
      assert.equal(receipt.status, "abort-invoked");
      assert.equal(invoked, 1);
      await receiver.scan();
      assert.equal(invoked, 1);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("correlated native questions", () => {
  it("retains old incarnations, rejects older receiver capability and malformed notification", async () => {
    const { startNativeReceiver, sendNativeMessage, publishQuestionNotification, claimQuestionNotification } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let sends = 0;
    const one = startNativeReceiver({ sessionFile, attempt: "a", send() { sends++; }, onError() {}, intervalMs: 10000 });
    let two: ReturnType<typeof startNativeReceiver> | undefined;
    try {
      const q = one.askQuestion({ name: "child", agent: "worker", question: "Which?" });
      publishQuestionNotification(q);
      assert.throws(() => claimQuestionNotification(sessionFile, "a", "wrong", "worker"), /mismatch/i);
      assert.equal(existsSync(`${sessionFile}.ask`), true);
      two = startNativeReceiver({ sessionFile, attempt: "a", send() { sends++; }, onError() {}, intervalMs: 10000 });
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", questionId: q.questionId, message: "stale" }), /question/i);
      assert.throws(() => claimQuestionNotification(sessionFile, "a", "child", "worker"), /stale/i);
      const root = `${sessionFile}.native-messaging`, manifestFile = join(root, "current.json"), manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
      delete manifest.capabilities; writeFileSync(manifestFile, JSON.stringify(manifest));
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", questionId: q.questionId, message: "stale" }), /support/i);
      assert.equal(sends, 0);
      assert.equal(JSON.parse(readFileSync(join(root, q.incarnation, `question-${q.questionId}.json`), "utf8")).state, "pending");
    } finally { one.stop(); two?.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not observe an old incarnation reply after receiver replacement", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let sent = "", answers = 0;
    const old = startNativeReceiver({ sessionFile, attempt: "a", send(t: string) { sent = t; }, onAnswered() { answers++; }, onError() {}, intervalMs: 10000 });
    let replacement: ReturnType<typeof startNativeReceiver> | undefined; const abort = new AbortController(); let pending: Promise<any> | undefined;
    try {
      const q = old.askQuestion({ name: "child", agent: "worker", question: "Which?" });
      pending = sendNativeMessage({ sessionFile, attempt: "a", message: "answer", questionId: q.questionId, signal: abort.signal }).catch((e: Error) => e);
      await old.scan(); assert.ok(sent);
      replacement = startNativeReceiver({ sessionFile, attempt: "a", send() {}, onError() {}, intervalMs: 10000 });
      await assert.rejects(old.observe({ role: "user", content: [{ type: "text", text: sent }] }), /superseded/);
      assert.equal(answers, 0);
      assert.equal(JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, q.incarnation, `question-${q.questionId}.json`), "utf8")).state, "pending");
    } finally { abort.abort(); await pending; old.stop(); replacement?.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("fails closed on partial question publication and on a tampered queued reply", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let sends = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() { sends++; }, onError() {}, intervalMs: 10000 });
    const original = fs.linkSync, abort = new AbortController(); let pending: Promise<any> | undefined;
    try {
      const q = receiver.askQuestion({ name: "child", agent: "worker", question: "Which?" });
      pending = sendNativeMessage({ sessionFile, attempt: "a", questionId: q.questionId, message: "answer", signal: abort.signal }).catch((e: Error) => e);
      const slot = join(`${sessionFile}.native-messaging`, q.incarnation, "0", "envelope.json");
      const envelope = JSON.parse(readFileSync(slot, "utf8")); envelope.questionId = "00000000-0000-4000-8000-000000000000";
      writeFileSync(slot, JSON.stringify(envelope));
      await assert.rejects(receiver.scan(), /question/i); assert.equal(sends, 0);
    } finally { abort.abort(); await pending; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
    const dir2 = realpathSync(createTestDir()), file2 = join(dir2, "child.jsonl");
    const other = startNativeReceiver({ sessionFile: file2, attempt: "a", send() {}, onError() {}, intervalMs: 10000 });
    try {
      fs.linkSync = ((a: any, b: any) => { if (/question-[0-9a-f-]+\.json$/.test(String(b))) throw Object.assign(new Error("injected"), { code: "EIO" }); return original(a, b); }) as typeof fs.linkSync; syncBuiltinESMExports();
      assert.throws(() => other.askQuestion({ name: "child", agent: "worker", question: "Which?" }), /injected/);
      fs.linkSync = original; syncBuiltinESMExports();
      assert.throws(() => other.askQuestion({ name: "child", agent: "worker", question: "Again?" }), /ENOENT/);
    } finally { fs.linkSync = original; syncBuiltinESMExports(); other.stop(); rmSync(dir2, { recursive: true, force: true }); }
  });
  it("does not resend a notification after a durable notification intent", async () => {
    const { startNativeReceiver, publishQuestionNotification, claimQuestionNotification } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, onError() {}, intervalMs: 10000 });
    try {
      const q = receiver.askQuestion({ name: "child", agent: "worker", question: "Which?" });
      publishQuestionNotification(q);
      assert.equal(claimQuestionNotification(sessionFile, "a", "child", "worker")?.questionId, q.questionId);
      assert.equal(claimQuestionNotification(sessionFile, "a", "child", "worker"), undefined);
      const intent = join(`${sessionFile}.native-messaging`, q.incarnation, `notification-${q.questionId}.json`);
      writeFileSync(intent, "{");
      assert.throws(() => claimQuestionNotification(sessionFile, "a", "child", "worker"), /malformed/i);
      assert.equal(existsSync(`${sessionFile}.ask`), true);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not clear waiting or publish a receipt when answered persistence fails", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), sent: string[] = [], answered: string[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(t: string) { sent.push(t); }, onAnswered(id: string) { answered.push(id); }, onError() {}, intervalMs: 10000 });
    const original = fs.renameSync, abort = new AbortController(); let pending: Promise<any> | undefined;
    try {
      const q = receiver.askQuestion({ name: "child", agent: "worker", question: "Which?" });
      pending = sendNativeMessage({ sessionFile, attempt: "a", message: "answer", questionId: q.questionId, signal: abort.signal }).catch((e: Error) => e);
      await receiver.scan();
      fs.renameSync = ((a: any, b: any) => { if (String(b).endsWith(`question-${q.questionId}.json`)) throw Object.assign(new Error("injected"), { code: "EIO" }); return original(a, b); }) as typeof fs.renameSync; syncBuiltinESMExports();
      await assert.rejects(receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] }] }), /injected/);
      assert.deepEqual(answered, []);
      const store = join(`${sessionFile}.native-messaging`, q.incarnation);
      assert.equal(JSON.parse(readFileSync(join(store, `question-${q.questionId}.json`), "utf8")).state, "pending");
      assert.equal(existsSync(join(store, "0", "receipt.json")), false);
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "again", questionId: q.questionId }), /intent/i);
    } finally { fs.renameSync = original; syncBuiltinESMExports(); abort.abort(); await pending; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("resolves only the exact pending question after runtime observation and excludes competing replies", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), sent: string[] = [], answered: string[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent.push(text); }, onAnswered(id: string) { answered.push(id); }, onError() {}, intervalMs: 10000 });
    const abort = new AbortController(); let pending: Promise<any> | undefined;
    try {
      const question = receiver.askQuestion({ name: "child", agent: "worker", question: "Which?" });
      assert.match(question.questionId, /^[0-9a-f-]{36}$/);
      assert.throws(() => receiver.askQuestion({ name: "child", agent: "worker", question: "Another?" }), /pending/i);
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "bad", questionId: "00000000-0000-4000-8000-000000000000" }), /question/i);
      pending = sendNativeMessage({ sessionFile, attempt: "a", message: "answer", questionId: question.questionId, signal: abort.signal, timeoutMs: 1000 });
      await receiver.scan(); assert.equal(sent.length, 1); assert.deepEqual(answered, []);
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "duplicate", questionId: question.questionId }), /reply|intent/i);
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] + "wrong" }] });
      assert.deepEqual(answered, []);
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] }] });
      assert.deepEqual(answered, [question.questionId]);
      assert.equal((await pending).status, "runtime-observed");
      const next = receiver.askQuestion({ name: "child", agent: "worker", question: "Next?" });
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] }] });
      assert.deepEqual(answered, [question.questionId]);
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "late", questionId: question.questionId }), /question|reply/i);
      assert.notEqual(next.questionId, question.questionId);
    } finally { abort.abort(); await pending?.catch(() => {}); receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("native messaging production protocol", () => {
  for (const order of ["evidence-first", "unclaimed-first"]) for (const evidence of ["claim", "receipt"]) for (const variant of ["identical", "conflicting"]) {
    it(`fails closed on orphan ${evidence} before dispatch, ${order}, ${variant} duplicate`, async () => {
      const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
      const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), sent: string[] = [];
      const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent.push(text); }, onError() {}, intervalMs: 10000 });
      const abort = new AbortController(); let pending: Promise<void> | undefined;
      try {
        pending = assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "original", signal: abort.signal }), /uncertain/);
        const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8")), store = join(root, manifest.incarnation);
        const envelope = JSON.parse(readFileSync(join(store, "0", "envelope.json"), "utf8"));
        const orphan = order === "evidence-first" ? "0" : "1", unclaimed = order === "evidence-first" ? "1" : "0";
        if (orphan === "0") renameSync(join(store, "0"), join(store, "1"));
        mkdirSync(join(store, orphan), { mode: 0o700 });
        const record = { ...envelope, message: variant === "identical" ? envelope.message : "different", ...(evidence === "claim" ? { state: "dispatching" } : { status: "runtime-observed" }) };
        writeFileSync(join(store, orphan, `${evidence}.json`), JSON.stringify(record), { mode: 0o600 });
        await assert.rejects(receiver.scan(), /malformed or mismatched native (claim|receipt)/i);
        assert.equal(sent.length, 0);
        assert.equal(existsSync(join(store, unclaimed, "receipt.json")), false);
        assert.equal(existsSync(join(store, `id-${envelope.id}.json`)), false);
        assert.deepEqual(JSON.parse(readFileSync(join(store, orphan, `${evidence}.json`), "utf8")), record);
      } finally { abort.abort(); await pending; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
    });
  }
  it("waits for a genuinely empty unpublished slot", async () => {
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), sent: string[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent.push(text); }, onError() {}, intervalMs: 10000 });
    try {
      const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      mkdirSync(join(root, manifest.incarnation, "0"), { mode: 0o700 });
      await receiver.scan(); assert.deepEqual(sent, []);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("fails closed on a receipt without its slot claim", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), sent: string[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent.push(text); }, onError() {}, intervalMs: 10000 });
    const abort = new AbortController(); let pending: Promise<unknown> | undefined;
    try {
      pending = sendNativeMessage({ sessionFile, attempt: "a", message: "original", signal: abort.signal }).catch(() => undefined);
      const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8")), slot = join(root, manifest.incarnation, "0");
      const envelope = JSON.parse(readFileSync(join(slot, "envelope.json"), "utf8"));
      writeFileSync(join(slot, "receipt.json"), JSON.stringify({ ...envelope, status: "runtime-observed" }), { mode: 0o600 });
      await assert.rejects(receiver.scan(), /malformed or mismatched native receipt/i);
      assert.equal(sent.length, 0); assert.equal(existsSync(join(slot, "claim.json")), false);
    } finally { abort.abort(); await pending; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  for (const order of ["claimed-first", "unclaimed-first"]) for (const variant of ["identical", "conflicting"]) for (const intentState of ["missing", "mismatched", "malformed"]) {
    it(`fails closed before dispatch for ${intentState} claimed intent, ${order}, ${variant} duplicate`, async () => {
      const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
      const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), sent: string[] = [];
      const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent.push(text); }, onError() {}, intervalMs: 10000 });
      const abort = new AbortController(); let pending: Promise<void> | undefined;
      try {
        pending = assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "original", signal: abort.signal }), /uncertain/);
        await receiver.scan();
        assert.equal(sent.length, 1);
        const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8")), store = join(root, manifest.incarnation);
        const envelope = JSON.parse(readFileSync(join(store, "0", "envelope.json"), "utf8"));
        const intent = join(store, `id-${envelope.id}.json`);
        if (intentState === "missing") unlinkSync(intent);
        else writeFileSync(intent, intentState === "malformed" ? "{" : JSON.stringify({ ...envelope, message: "wrong", state: "dispatching" }));
        const claimed = order === "claimed-first" ? "0" : "1", duplicate = order === "claimed-first" ? "1" : "0";
        if (claimed === "1") renameSync(join(store, "0"), join(store, "1"));
        mkdirSync(join(store, duplicate), { mode: 0o700 });
        writeFileSync(join(store, duplicate, "envelope.json"), JSON.stringify({ ...envelope, message: variant === "identical" ? envelope.message : "different" }), { mode: 0o600 });
        await assert.rejects(receiver.scan(), /ENOENT|conflicting native message identity|malformed native messaging JSON/i);
        assert.equal(sent.length, 1, "partial claimed state must not dispatch again");
        assert.equal(existsSync(join(store, duplicate, "receipt.json")), false);
        assert.equal(existsSync(join(store, claimed, "receipt.json")), false);
        assert.ok(existsSync(join(store, claimed, "claim.json")), "claim evidence remains");
        if (intentState === "missing") assert.equal(existsSync(intent), false, "intent must not be reconstructed");
      } finally { abort.abort(); await pending; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
    });
  }
  it("does not dispatch duplicate message identities across slots", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const sent: string[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent.push(text); }, onError() {}, intervalMs: 10000 });
    const abort = new AbortController();
    let settled: Promise<unknown> | undefined;
    try {
      const pending = sendNativeMessage({ sessionFile, attempt: "a", message: "hello", signal: abort.signal, timeoutMs: 500 });
      settled = pending.catch(() => undefined);
      const root = `${sessionFile}.native-messaging`;
      const manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const store = join(root, manifest.incarnation);
      mkdirSync(join(store, "1"), { mode: 0o700 });
      writeFileSync(join(store, "1", "envelope.json"), readFileSync(join(store, "0", "envelope.json")), { mode: 0o600 });
      await receiver.scan();
      assert.equal(sent.length, 1, "identical message identity must dispatch at most once");
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] }] });
      const receipt = JSON.parse(readFileSync(join(store, "0", "receipt.json"), "utf8"));
      assert.equal(receipt.status, "runtime-observed");
      assert.equal(existsSync(join(store, "1", "receipt.json")), false);
    } finally { abort.abort(); await settled; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("fails closed on a conflicting duplicate identity", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), sent: string[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent.push(text); }, onError() {}, intervalMs: 10000 });
    const abort = new AbortController(); let pending: Promise<void> | undefined;
    try {
      pending = assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "original", signal: abort.signal }), /uncertain/);
      await receiver.scan();
      const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8")), store = join(root, manifest.incarnation);
      const envelope = JSON.parse(readFileSync(join(store, "0", "envelope.json"), "utf8")); envelope.message = "different";
      mkdirSync(join(store, "1"), { mode: 0o700 }); writeFileSync(join(store, "1", "envelope.json"), JSON.stringify(envelope), { mode: 0o600 });
      await assert.rejects(receiver.scan(), /conflicting native message identity/i);
      assert.equal(sent.length, 1); assert.equal(existsSync(join(store, "1", "receipt.json")), false);
    } finally { abort.abort(); await pending; receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects oversized encoded records without poisoning the receiver", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let sent = "";
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(text: string) { sent = text; }, onError() {}, intervalMs: 10000 });
    try {
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "\0".repeat(7000), timeoutMs: 30 }), /encoded|record.*size/i);
      const pending = sendNativeMessage({ sessionFile, attempt: "a", message: "é\n\0ok", timeoutMs: 500 });
      await receiver.scan();
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent }] });
      assert.equal((await pending).status, "runtime-observed");
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("syncs created directory entries before dispatch", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const original = fs.fsyncSync; const synced: string[] = []; let atSend: string[] = [];
    const inode = (p: string) => { const s = statSync(p); return `${s.dev}:${s.ino}`; };
    fs.fsyncSync = ((fd: number) => { const s = fstatSync(fd); synced.push(`${s.dev}:${s.ino}`); return original(fd); }) as typeof fs.fsyncSync;
    syncBuiltinESMExports();
    let receiver: ReturnType<typeof startNativeReceiver> | undefined; const abort = new AbortController();
    try {
      receiver = startNativeReceiver({ sessionFile, attempt: "a", send() { atSend = [...synced]; }, onError() {}, intervalMs: 10000 });
      const pending = assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "x", signal: abort.signal }), /uncertain/);
      await receiver.scan(); abort.abort(); await pending;
      const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const store = join(root, manifest.incarnation), slot = join(store, "0");
      const parent = atSend.indexOf(inode(dir)), rootSync = atSend.indexOf(inode(root)), storeSync = atSend.indexOf(inode(store)), slotSync = atSend.indexOf(inode(slot));
      assert.ok(parent >= 0 && rootSync > parent && storeSync > rootSync && slotSync > storeSync, `directory sync ordering ${parent},${rootSync},${storeSync},${slotSync}`);
    } finally { abort.abort(); receiver?.stop(); fs.fsyncSync = original; syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("observes only the exact user payload; void send is not acceptance", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const sent: string[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "attempt1", send: (text: string) => { sent.push(text); }, onError: (e: Error) => { throw e; }, intervalMs: 10000 });
    try {
      const pending = sendNativeMessage({ sessionFile, attempt: "attempt1", message: "line one\nline two", timeoutMs: 500 });
      await receiver.scan();
      assert.equal(sent.length, 1);
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] + "wrong" }] });
      await receiver.scan();
      assert.equal(sent.length, 1, "claimed message must not redispatch");
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] }] });
      const result = await pending;
      assert.equal(result.status, "runtime-observed");
      assert.match(sent[0], /line one\nline two/);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("reports unobserved void dispatch as uncertain and rejects the wrong attempt", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const receiver = startNativeReceiver({ sessionFile, attempt: "attempt1", send() {}, onError() {}, intervalMs: 10000 });
    try {
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "wrong", message: "hello", timeoutMs: 30 }), /identity/i);
      const pending = sendNativeMessage({ sessionFile, attempt: "attempt1", message: "hello", timeoutMs: 30 });
      await receiver.scan();
      await assert.rejects(pending, /uncertain/i);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
});


describe("single-tool correlated reply contract", () => {
  async function withChild(check: (f: any) => Promise<void>, ask = true) {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const keys = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_TREE_GRANT", "PI_SUBAGENT_ACTIVITY_FILE"];
    const saved = keys.map(key => process.env[key]);
    const countKey = Symbol.for("pi-subagents/running-children-count"), savedCount = (globalThis as any)[countKey];
    const handlers = new Map<string, Function[]>(), tools: any[] = [], diagnostics: Error[] = [];
    const parent = createMockExtensionApi(); subagentsModule.default(parent.api);
    const tool = parent.registeredTools.find(t => t.name === "subagent_message");
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const running = { id: "single-tool-attempt", name: "single-tool-child", agent: "worker", sessionFile, startTime: Date.now() };
    let sends = 0, shutdown = 0;
    const ctx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} }, shutdown() { shutdown++; } };
    const emit = async (name: string, event: any = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool(t: any) { tools.push(t); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) {
      sends++; void emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } }).catch(e => diagnostics.push(e));
    } } as any;
    try {
      Object.assign(process.env, { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_ID: running.id, PI_SUBAGENT_NAME: running.name, PI_SUBAGENT_AGENT: running.agent, PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_ACTIVITY_FILE: join(dir, "activity.json") });
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      (globalThis as any)[countKey] = () => 0; // Separate parent/child process globals.
      writeFileSync(sessionFile, JSON.stringify(SESSION_HEADER) + "\n");
      subagentDoneExtension(child); await emit("session_start"); await emit("agent_start");
      map.set(running.id, running);
      const question = ask ? await tools.find(t => t.name === "ask_question").execute("q", { question: "Which implementation?" }) : undefined;
      const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const store = join(root, manifest.incarnation);
      await check({ dir, sessionFile, root, store, running, map, questionId: question?.details.questionId, tool, emit,
        invoke: (params: any) => tool.execute("id", { name: running.name, ...params }, undefined, undefined, {}),
        ask: () => tools.find(t => t.name === "ask_question").execute("q", { question: "A question arriving after publication?" }),
        state: () => ({ sends, shutdown }),
        records: () => readdirSync(root, { recursive: true }).sort(),
      });
      assert.deepEqual(diagnostics, []);
    } finally {
      await emit("session_shutdown", { reason: "quit" }); map.delete(running.id);
      if (savedCount === undefined) delete (globalThis as any)[countKey]; else (globalThis as any)[countKey] = savedCount;
      keys.forEach((key, i) => restoreEnvVar(key, saved[i])); rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const delivery of [undefined, "native"]) {
    it(`questionId selects observed native reply with delivery=${delivery}`, { timeout: 5000 }, async () => {
      await withChild(async f => {
        const result = await f.invoke({ message: "Use the existing implementation", questionId: f.questionId, ...(delivery ? { delivery } : {}) });
        assert.equal(result.details.status, "runtime-observed"); assert.equal(f.state().sends, 1);
        assert.equal(JSON.parse(readFileSync(join(f.store, `question-${f.questionId}.json`), "utf8")).state, "answered");
        await f.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
        assert.equal(f.state().shutdown, 1);
        await assert.rejects(f.invoke({ message: "duplicate", questionId: f.questionId }), /question|reply/i);
        assert.equal(f.state().sends, 1);
      });
    });
  }

  for (const delivery of [undefined, "native", "terminal"]) {
    it(`pending question rejects uncorrelated delivery=${delivery} before publication with exact recovery`, { timeout: 5000 }, async () => {
      await withChild(async f => {
        unlinkSync(`${f.sessionFile}.ask`); // The durable question, not the notification, is authoritative.
        const before = f.records();
        const result = await f.invoke({ message: "Return now", ...(delivery ? { delivery } : {}) });
        assert.equal(result.isError, true); assert.equal(result.details.questionId, f.questionId);
        assert.equal(result.details.attempt, f.running.id);
        assert.match(result.content[0].text, /subagent_message\(/); assert.ok(result.content[0].text.includes(f.questionId));
        assert.deepEqual(f.records(), before, "refusal must not allocate inbox slots or reply intents");
        assert.deepEqual(f.state(), { sends: 0, shutdown: 0 });
        await f.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
        assert.equal(f.state().shutdown, 0);
      });
    });
  }

  it("rejects terminal plus questionId and stale IDs without publication", async () => {
    await withChild(async f => {
      const before = f.records();
      await assert.rejects(f.invoke({ message: "answer", questionId: f.questionId, delivery: "terminal" }), /terminal/i);
      for (const questionId of ["not-an-id", "00000000-0000-4000-8000-000000000000"]) {
        await assert.rejects(f.invoke({ message: "answer", questionId }), /question/i);
      }
      assert.deepEqual(f.records(), before); assert.equal(f.state().sends, 0);
    });
  });

  it("native-only Pi routing rejects terminal injection even before any question", async () => {
    await withChild(async f => {
      const before = f.records();
      await assert.rejects(f.invoke({ message: "guidance", delivery: "terminal" }), /native|terminal/i);
      assert.deepEqual(f.records(), before); assert.equal(f.state().sends, 0);
      const result = await f.invoke({ message: "ordinary native guidance" });
      assert.equal(result.details.status, "runtime-observed"); assert.equal(f.state().sends, 1);
    }, false);
  });

  it("receiver refuses guidance when a question appears after sender preflight", { timeout: 5000 }, async () => {
    await withChild(async f => {
      const sending = f.invoke({ message: "guidance already published" });
      const question = await f.ask();
      const result = await sending;
      assert.equal(result.isError, true); assert.equal(result.details.questionId, question.details.questionId);
      assert.equal(f.state().sends, 0);
      const receipt = JSON.parse(readFileSync(join(f.store, "0", "receipt.json"), "utf8"));
      assert.equal(receipt.status, "failed"); assert.equal(receipt.reason, "question-pending");
      const answer = await f.invoke({ message: "Actual answer", questionId: question.details.questionId });
      assert.equal(answer.details.status, "runtime-observed"); assert.equal(f.state().sends, 1);
    }, false);
  });

  it("the read-only lookup distinguishes absence from corrupt publication without claiming a notification", async () => {
    const { readPendingNativeQuestion } = await import("../pi-extension/subagents/native-messaging.ts");
    await withChild(async f => {
      const before = f.records();
      const pending = readPendingNativeQuestion(f.sessionFile, f.running.id);
      assert.equal(pending?.questionId, f.questionId); assert.equal(pending?.attempt, f.running.id);
      assert.deepEqual(f.records(), before);
      assert.throws(() => readPendingNativeQuestion(f.sessionFile, "wrong-attempt"), /identity/i);
    });
    const dir = realpathSync(createTestDir());
    try { assert.equal(readPendingNativeQuestion(join(dir, "no-receiver"), "absent"), undefined); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  for (const damage of ["manifest", "capabilities", "pointer", "missing-record", "permissions"]) {
    it(`fails closed on ${damage} before allocating ordinary work`, async () => {
      await withChild(async f => {
        if (damage === "manifest") writeFileSync(join(f.root, "current.json"), "{");
        if (damage === "capabilities") {
          const manifest = JSON.parse(readFileSync(join(f.root, "current.json"), "utf8"));
          writeFileSync(join(f.root, "current.json"), JSON.stringify({ ...manifest, capabilities: "not-an-array" }));
        }
        if (damage === "pointer") writeFileSync(join(f.store, "question-current.json"), JSON.stringify({ version: 2 }));
        if (damage === "missing-record") unlinkSync(join(f.store, `question-${f.questionId}.json`));
        if (damage === "permissions") chmodSync(f.root, 0o755);
        const before = f.records();
        try {
          await assert.rejects(f.invoke({ message: "ordinary work" }), /uncertain|malformed|unsafe|ENOENT/i);
          assert.deepEqual(f.records(), before); assert.equal(f.state().sends, 0);
        } finally { if (damage === "permissions") chmodSync(f.root, 0o700); }
      });
    });
  }

  it("questionId cannot resume a finished child or target an external CLI", async () => {
    await withChild(async f => {
      const before = f.records();
      f.map.set(f.running.id, { ...f.running, cli: "claude" });
      await assert.rejects(f.invoke({ message: "answer", questionId: f.questionId }), /running native|native.*child/i);
      f.map.delete(f.running.id);
      await assert.rejects(f.invoke({ message: "answer", questionId: f.questionId }), /running native|native.*child/i);
      assert.deepEqual(f.records(), before); assert.equal(f.state().sends, 0);
    });
  });
});

describe("native messaging registered routing", () => {
  it("accepts checkpoint text alongside reasoning without accepting ambiguous reports", async () => {
    const { startNativeReceiver, preflightNativeCheckpoint, sendNativeCheckpoint, readNativeCheckpoint } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-checkpoint-reasoning-"))), sessionFile = join(dir, "child"), rootSession = join(dir, "root");
    writeFileSync(rootSession, ""); let sent = "", verified = false;
    const abort = new AbortController(), receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send(text) { sent = text; }, onError(error) { throw error; }, intervalMs: 10000 });
    let pending: Promise<unknown> | undefined;
    try {
      const incarnation = preflightNativeCheckpoint(sessionFile, "runtime").incarnation;
      const binding = { sessionFile, rootSession, attempt: "runtime", reservationAttempt: "reservation", incarnation, id: "6eed3a64-611c-4c65-a5fd-16bb09f9b11e" };
      pending = sendNativeCheckpoint(binding, abort.signal, 1000).then(() => null, error => error);
      await receiver.scan(); await receiver.observe({ role: "user", content: [{ type: "text", text: sent }] }); assert.equal(await pending, null);
      const prefix = `[checkpoint-report ${binding.id} ${incarnation}]\n`, text = { type: "text", text: prefix + "visible report" };
      const thinking = { type: "thinking", thinking: prefix + "private reasoning" };
      const message = (content: any[], stopReason = "stop", role = "assistant") => ({ role, stopReason, content });
      for (const invalid of [message([thinking]), message([text, { type: "text", text: "ambiguous" }]), message([thinking, text, { type: "image", data: "unused" }]), message([null, text]), message([text, { type: "toolCall", name: "unexpected" }]), message([thinking, { type: "text", text: `[checkpoint-report ${binding.id} wrong]\nstale` }]), ...["aborted", "error", "length", "toolUse"].map(reason => message([thinking, text], reason)), message([thinking, text], "stop", "user")]) {
        await receiver.observe(invalid); assert.equal(readNativeCheckpoint(binding).report, null, "invalid report must remain unavailable");
      }
      await receiver.observe(message([thinking, text]));
      assert.equal(readNativeCheckpoint(binding).report, "visible report", "reasoning must not hide a valid single-text checkpoint");
      await receiver.observe(message([text])); await receiver.observe(message([text, thinking, thinking]));
      assert.equal(readNativeCheckpoint(binding).report, "visible report"); assert.equal(readNativeCheckpoint(binding).reportConflict, "unknown");
      assert.doesNotMatch(readFileSync(join(`${sessionFile}.native-messaging`, incarnation, "0", "report.json"), "utf8"), /private reasoning/);
      await receiver.observe(message([thinking, { type: "text", text: prefix + "conflicting report" }]));
      assert.equal(readNativeCheckpoint(binding).report, "visible report"); assert.equal(readNativeCheckpoint(binding).reportConflict, "confirmed");
      verified = true;
    } finally { abort.abort(); receiver.stop(); await pending; if (verified) rmSync(dir, { recursive: true, force: true }); }
  });
  it("exposes subtree participant progress in model-visible status without report bodies", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, recordSubtreeCheckpointIntent, advanceSubtreeController } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver, preflightNativeCheckpoint, sendNativeCheckpoint } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-subtree-visible-status-"))), rootSession = join(dir, "root"), sessionFile = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 1, maxDepth: 1, maxTotalLaunches: 1 })); writeFileSync(rootSession, ""); writeFileSync(sessionFile, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: rootSession }))!, reservation = await reserveDelegation(tree, { childSession: sessionFile, attempt: "reservation", depth: 1 });
    const grant = await bindDelegation(reservation, { toolAllowlist: "ask_question" }), childTree = (await openDelegationTree({ cwd: dir, sessionFile, inherited: grant }))!;
    let sent = "", verified = false; const abort = new AbortController();
    const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send(text) { sent = text; }, async subtreeStop() {}, onError(error) { throw error; }, intervalMs: 10000 });
    let pending: Promise<unknown> | undefined;
    try {
      const requestId = "39d260f8-701f-40f5-ae73-9f855e706295", id = "6eed3a64-611c-4c65-a5fd-16bb09f9b11e", incarnation = preflightNativeCheckpoint(sessionFile, "runtime").incarnation;
      const identity = { reservationAttempt: "reservation", runtimeAttempt: "runtime", incarnation }, binding = { sessionFile, rootSession, attempt: "runtime", reservationAttempt: "reservation", incarnation, id };
      await fenceSubtreeStop(tree, { requestId, ownerSession: rootSession, ownerAttempt: null, targetSession: sessionFile, ...identity }, () => true);
      for (const [before, after] of [["unavailable", "accepted"], ["accepted", "dispatching"], ["dispatching", "draining"], ["draining", "checkpointing"], ["checkpointing", "awaiting-report"]] as const) await advanceSubtreeController(childTree, requestId, identity, [before], after, () => true);
      await recordSubtreeCheckpointIntent(childTree, requestId, identity, id, () => true);
      pending = sendNativeCheckpoint(binding, abort.signal, 1000).then(() => null, error => error);
      await receiver.scan(); await receiver.observe({ role: "user", content: [{ type: "text", text: sent }] }); assert.equal(await pending, null);
      const parent = createMockExtensionApi(); subagentsModule.default(parent.api);
      const stop = parent.registeredTools.find(t => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "root", getSessionFile: () => rootSession } };
      const status = () => stop.execute("id", { action: "subtree-stop-status", requestId }, undefined, undefined, ctx);
      const first = await status(); assert.match(first.content[0].text, /"participants"/, "participant state must be in model-visible content, not only details");
      const visible = (result: any) => JSON.parse(result.content[0].text.slice(result.content[0].text.indexOf("\n") + 1));
      const firstVisible = visible(first); assert.equal(firstVisible.requestId, requestId); assert.equal(firstVisible.fence, "persisted"); assert.equal(firstVisible.participants.length, 1);
      const participant = firstVisible.participants[0]; assert.equal(participant.reservationAttempt, "reservation"); assert.equal(participant.active, true); assert.deepEqual(participant.binding, first.details.participants[0].binding);
      assert.equal(participant.binding.controller, "awaiting-report"); assert.equal(participant.binding.checkpointId, id); assert.equal(participant.binding.shutdown, "none"); assert.equal(participant.binding.numericExit, null);
      assert.equal(participant.evidence.receipt, "unavailable"); assert.equal(participant.checkpoint.receipt, "runtime-observed"); assert.equal(participant.checkpoint.reportAvailable, false); assert.equal(participant.checkpoint.reportConflict, "unknown");
      await receiver.observe({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${id} ${incarnation}]\nprivate checkpoint body` }] });
      const after = await status(); assert.equal(visible(after).participants[0].checkpoint.reportAvailable, true); assert.equal(after.details.participants[0].checkpoint.report, "private checkpoint body"); assert.doesNotMatch(after.content[0].text, /private checkpoint body/);
      verified = true;
    } finally { abort.abort(); receiver.stop(); await pending; if (verified) rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not assert conflict absence after report-conflict persistence fails and receiver restarts", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceDelegationTree, fenceSubtreeStop, recordSubtreeCheckpointIntent } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver, preflightNativeCheckpoint, sendNativeCheckpoint, readNativeCheckpoint } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const mode of ["checkpoint", "subtree"]) {
    const dir = realpathSync(createTestDir()), rootSession = join(dir, "root"), sessionFile = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 4 })); writeFileSync(rootSession, ""); writeFileSync(sessionFile, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: rootSession }))!;
    const reservation = await reserveDelegation(tree, { childSession: sessionFile, attempt: "reservation", depth: 1 }), grant = await bindDelegation(reservation, { toolAllowlist: "read" });
    const childTree = (await openDelegationTree({ cwd: dir, sessionFile, inherited: grant }))!;
    let notify!: () => void; const sent = new Promise<void>(resolve => { notify = resolve; });
    const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send() { notify(); }, onError(error: Error) { throw error; }, intervalMs: 5 });
    const savedGrant = process.env.PI_SUBAGENT_TREE_GRANT, originalLink = fs.linkSync; delete process.env.PI_SUBAGENT_TREE_GRANT;
    const parent = createMockExtensionApi(), controller = new AbortController(); let replacement: ReturnType<typeof startNativeReceiver> | undefined;
    try {
      const incarnation = preflightNativeCheckpoint(sessionFile, "runtime").incarnation, id = "6eed3a64-611c-4c65-a5fd-16bb09f9b11e", requestId = mode === "checkpoint" ? id : "39d260f8-701f-40f5-ae73-9f855e706295";
      const binding = { sessionFile, rootSession, attempt: "runtime", reservationAttempt: "reservation", incarnation, id };
      const fence = { requestId, ownerSession: rootSession, ownerAttempt: null, targetSession: sessionFile, reservationAttempt: "reservation", runtimeAttempt: "runtime", incarnation };
      if (mode === "checkpoint") await fenceDelegationTree(tree, fence, () => true);
      else { await fenceSubtreeStop(tree, fence, () => true); await recordSubtreeCheckpointIntent(childTree, requestId, { reservationAttempt: "reservation", runtimeAttempt: "runtime", incarnation }, id, () => true); }
      const pending = sendNativeCheckpoint(binding, controller.signal).then(() => null, (e: Error) => e); await sent;
      const message = (body: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${id} ${incarnation}]\n${body}` }] });
      await receiver.observe(message("first"));
      try {
        fs.linkSync = ((from: any, to: any) => { if (String(to).endsWith("/report-conflict.json")) throw new Error("injected conflict failure"); return originalLink(from, to); }) as typeof fs.linkSync; syncBuiltinESMExports();
        await assert.rejects(receiver.observe(message("second")), /injected conflict failure/);
      } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); }
      subagentsModule.default(parent.api); const stop = parent.registeredTools.find((t: any) => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "root", getSessionFile: () => rootSession } };
      const status = () => stop.execute("id", { action: mode === "checkpoint" ? "checkpoint-status" : "subtree-stop-status", requestId }, undefined, undefined, ctx);
      const evidence = (result: any) => mode === "checkpoint" ? result.details : result.details.participants[0].checkpoint;
      assert.equal(readNativeCheckpoint(binding).report, "first"); const before = await status(); assert.equal(evidence(before).reportConflict, "unknown"); if (mode === "checkpoint") assert.match(before.content[0].text, /report conflict=unknown/);
      receiver.stop(); controller.abort(); await pending;
      replacement = startNativeReceiver({ sessionFile, attempt: "runtime", send() { throw new Error("unexpected replay"); }, onError(error: Error) { throw error; }, intervalMs: 5 });
      await replacement.scan(); const after = await status();
      assert.equal(evidence(after).report, "first"); assert.equal(evidence(after).reportConflict, "unknown"); if (mode === "checkpoint") assert.match(after.content[0].text, /report conflict=unknown/); assert.equal(readNativeCheckpoint(binding).reportConflict, "unknown");
      if (mode === "subtree") assert.equal(after.details.participants[0].active, true);
    } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); controller.abort(); receiver.stop(); replacement?.stop(); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", savedGrant); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("keeps the question pending when it appears after checkpoint preflight and before dispatch", async () => {
    const { openDelegationTree, reserveDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const dir = realpathSync(createTestDir()), parentFile = join(dir, "parent"), sessionFile = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 4 }));
    writeFileSync(parentFile, ""); writeFileSync(sessionFile, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: parentFile }))!;
    const reservation = await reserveDelegation(tree, { childSession: sessionFile, attempt: "reservation", depth: 1 });
    const savedSession = process.env.PI_SUBAGENT_SESSION, savedId = process.env.PI_SUBAGENT_ID, savedGrant = process.env.PI_SUBAGENT_TREE_GRANT;
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "runtime"; delete process.env.PI_SUBAGENT_TREE_GRANT;
    const handlers = new Map<string, Function[]>(), tools: any[] = []; let dispatches = 0;
    const emit = async (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) await fn(...args); };
    const childApi = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool(t: any) { tools.push(t); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { dispatches++; } } as any;
    const childCtx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} } }, map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi(), originalLink = fs.linkSync;
    try {
      subagentDoneExtension(childApi); await emit("session_start", {}, childCtx);
      map.set("runtime", { id: "runtime", parentSessionId: "parent-id", name: "worker", sessionFile, delegationReservation: reservation, abortController: new AbortController() });
      subagentsModule.default(parent.api);
      const ask = tools.find(t => t.name === "ask_question"), stop = parent.registeredTools.find((t: any) => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => parentFile } };
      let question: Promise<any> | undefined;
      fs.linkSync = ((from: any, to: any) => { const result = originalLink(from, to); if (String(to).endsWith("/envelope.json")) question = ask.execute("ask", { question: "Which?" }, undefined, undefined, childCtx); return result; }) as typeof fs.linkSync; syncBuiltinESMExports();
      const outcome = await stop.execute("id", { action: "checkpoint-drain", scope: "tree", name: "worker" }, undefined, undefined, ctx).then(() => null, (e: Error) => e);
      await question; assert.ok(outcome); assert.match(outcome.message, /fence retained|fenced/i); assert.equal(dispatches, 0);
      const state = JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")), status = await stop.execute("id", { action: "checkpoint-status", requestId: state.fence.requestId }, undefined, undefined, ctx);
      assert.equal(state.version, 2); assert.equal(status.details.receipt, "failed"); assert.equal(status.details.drained, false);
      const { preflightNativeCheckpoint } = await import("../pi-extension/subagents/native-messaging.ts");
      assert.throws(() => preflightNativeCheckpoint(sessionFile, "runtime"), /pending question/);
    } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); map.delete("runtime"); await emit("session_shutdown", {}, childCtx); restoreEnvVar("PI_SUBAGENT_SESSION", savedSession); restoreEnvVar("PI_SUBAGENT_ID", savedId); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", savedGrant); rmSync(dir, { recursive: true, force: true }); }
  });
  it("refuses checkpoint dispatch when the receiver manifest becomes malformed after preflight", async () => {
    const { startNativeReceiver, preflightNativeCheckpoint, sendNativeCheckpoint, readNativeCheckpoint } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child"), rootSession = join(dir, "root");
    writeFileSync(sessionFile, ""); writeFileSync(rootSession, "");
    let calls = 0; const errors: Error[] = [];
    const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send() { calls++; }, onError(error: Error) { errors.push(error); }, intervalMs: 5 });
    const originalLink = fs.linkSync, currentPath = join(`${sessionFile}.native-messaging`, "current.json");
    try {
      const binding = { sessionFile, rootSession, attempt: "runtime", reservationAttempt: "reservation", incarnation: preflightNativeCheckpoint(sessionFile, "runtime").incarnation, id: "f79d85e1-5046-47ab-993e-984f9c828804" };
      fs.linkSync = ((from: any, to: any) => {
        const result = originalLink(from, to);
        if (String(to).endsWith("/claim.json")) { const manifest = JSON.parse(readFileSync(currentPath, "utf8")); manifest.capabilities.push({ invalid: true }); writeFileSync(currentPath, JSON.stringify(manifest)); }
        return result;
      }) as typeof fs.linkSync; syncBuiltinESMExports();
      await assert.rejects(sendNativeCheckpoint(binding, undefined, 500), /receiver refused dispatch/);
      assert.equal(calls, 0); assert.equal(errors.length, 1);
      assert.equal(readNativeCheckpoint(binding).receipt, "failed");
    } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("retains uncertain delivery when checkpoint receipt publication fails and ignores a late event after shutdown", async () => {
    const { startNativeReceiver, preflightNativeCheckpoint, sendNativeCheckpoint, readNativeCheckpoint } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child"), rootSession = join(dir, "root");
    writeFileSync(sessionFile, ""); writeFileSync(rootSession, "");
    let text = "", wake!: () => void; const sent = new Promise<void>(resolve => { wake = resolve; });
    const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send(value: string) { text = value; wake(); }, onError(error: Error) { throw error; }, intervalMs: 5 });
    const controller = new AbortController(), originalLink = fs.linkSync;
    try {
      const binding = { sessionFile, rootSession, attempt: "runtime", reservationAttempt: "reservation", incarnation: preflightNativeCheckpoint(sessionFile, "runtime").incarnation, id: "417d6533-b8e6-48c2-b577-c44ba625f840" };
      const outcome = sendNativeCheckpoint(binding, controller.signal).then(() => null, (error: Error) => error);
      await sent;
      try {
        fs.linkSync = ((from: any, to: any) => { if (String(to).endsWith("/receipt.json")) throw new Error("injected receipt write failure"); return originalLink(from, to); }) as typeof fs.linkSync;
        syncBuiltinESMExports();
        await assert.rejects(receiver.observe({ role: "user", content: [{ type: "text", text }] }), /injected receipt/);
      } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); }
      receiver.stop();
      await receiver.observe({ role: "user", content: [{ type: "text", text }] });
      controller.abort(); assert.match((await outcome)!.message, /uncertain|cancel/i);
      assert.deepEqual(readNativeCheckpoint(binding), { request: "published", receipt: "unavailable", report: null, reportConflict: "unknown" });
    } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("retains the public fence after cancellation, deadline, or receiver shutdown without replay", async () => {
    const { openDelegationTree, reserveDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const mode of ["cancel", "deadline", "shutdown", "ownership", "replacement"]) {
      const dir = realpathSync(createTestDir()), parentFile = join(dir, "parent"), sessionFile = join(dir, "child");
      mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 4 }));
      writeFileSync(parentFile, ""); writeFileSync(sessionFile, "");
      const tree = (await openDelegationTree({ cwd: dir, sessionFile: parentFile }))!;
      const reservation = await reserveDelegation(tree, { childSession: sessionFile, attempt: "reservation", depth: 1 });
      let notify!: () => void, calls = 0; const sent = new Promise<void>(resolve => { notify = resolve; });
      const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send() { calls++; notify(); }, onError(error: Error) { throw error; }, intervalMs: 5 });
      const savedGrant = process.env.PI_SUBAGENT_TREE_GRANT; delete process.env.PI_SUBAGENT_TREE_GRANT;
      const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi(), controller = new AbortController();
      try {
        const child = { id: "runtime", parentSessionId: "parent-id", name: "worker", sessionFile, delegationReservation: reservation, abortController: new AbortController() };
        if (mode === "ownership" || mode === "replacement") {
          let checks = 0; Object.defineProperty(child, "trackingState", { get: () => { if (++checks >= 3) { if (mode === "ownership") return "retained-uncertain"; map.set("runtime", { ...child, trackingState: undefined }); } return undefined; } });
        }
        map.set("runtime", child);
        subagentsModule.default(parent.api);
        const tool = parent.registeredTools.find((t: any) => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => parentFile } };
        const outcome = tool.execute("id", { name: "worker", action: "checkpoint-drain", scope: "tree" }, controller.signal, undefined, ctx).then(() => null, (error: Error) => error);
        if (mode !== "ownership" && mode !== "replacement") await sent;
        if (mode === "cancel") controller.abort();
        if (mode === "shutdown") receiver.stop();
        const error = await outcome; assert.ok(error); assert.match(error.message, /fence retained|fenced/i);
        const state = JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8"));
        assert.equal(state.version, 2); assert.match(error.message, new RegExp(state.fence.requestId));
        const status = await tool.execute("id", { action: "checkpoint-status", requestId: state.fence.requestId }, undefined, undefined, ctx);
        assert.equal(status.details.drained, false); assert.equal(status.details.receipt, "unavailable");
        await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "other"), attempt: "other", depth: 1 }), /fenced/);
        assert.equal(calls, mode === "ownership" || mode === "replacement" ? 0 : 1);
      } finally { map.delete("runtime"); receiver.stop(); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", savedGrant); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("refuses public checkpoint while a correlated question is pending without fencing", async () => {
    const { openDelegationTree, reserveDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), parentFile = join(dir, "parent"), sessionFile = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 4 }));
    writeFileSync(parentFile, ""); writeFileSync(sessionFile, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: parentFile }))!;
    const reservation = await reserveDelegation(tree, { childSession: sessionFile, attempt: "reservation", depth: 1 });
    const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send() { throw new Error("unexpected dispatch"); }, onError(error: Error) { throw error; } });
    const savedGrant = process.env.PI_SUBAGENT_TREE_GRANT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi();
    try {
      receiver.askQuestion({ name: "worker", agent: "fixture", question: "Which?" });
      map.set("runtime", { id: "runtime", parentSessionId: "parent-id", name: "worker", sessionFile, delegationReservation: reservation, abortController: new AbortController() });
      subagentsModule.default(parent.api);
      const tool = parent.registeredTools.find((t: any) => t.name === "subagent_stop");
      await assert.rejects(tool.execute("id", { name: "worker", action: "checkpoint-drain", scope: "tree" }, undefined, undefined, { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => parentFile } }), /pending question/);
      assert.equal(JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).version, 1);
    } finally { map.delete("runtime"); receiver.stop(); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", savedGrant); rmSync(dir, { recursive: true, force: true }); }
  });
  it("preflights pending questions and retains checkpoint evidence without replay after receiver stop", async () => {
    const { startNativeReceiver, preflightNativeCheckpoint, sendNativeCheckpoint, readNativeCheckpoint } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child"), rootSession = join(dir, "root");
    writeFileSync(sessionFile, ""); writeFileSync(rootSession, "");
    let dispatched = "", dispatch!: () => void, errors: Error[] = [], calls = 0;
    const sent = new Promise<void>(resolve => { dispatch = resolve; });
    const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send(text: string) { calls++; dispatched = text; dispatch(); }, onError(error: Error) { errors.push(error); }, intervalMs: 5 });
    try {
      const incarnation = preflightNativeCheckpoint(sessionFile, "runtime").incarnation;
      const binding = { sessionFile, attempt: "runtime", incarnation, rootSession, reservationAttempt: "reservation", id: "65b11c6c-c547-45f0-b4e6-97c4f27ea215" };
      assert.deepEqual(readNativeCheckpoint(binding), { request: "unavailable", receipt: "unavailable", report: null, reportConflict: "unknown" });
      const request = sendNativeCheckpoint(binding, undefined, 1000);
      await sent;
      const store = join(`${sessionFile}.native-messaging`, incarnation), duplicate = join(store, "1");
      mkdirSync(duplicate, { mode: 0o700 }); copyFileSync(join(store, "0", "envelope.json"), join(duplicate, "envelope.json"));
      await receiver.scan(); assert.equal(calls, 1);
      assert.throws(() => readNativeCheckpoint(binding), /Conflicting checkpoint request evidence/);
      rmSync(duplicate, { recursive: true });
      receiver.stop();
      await assert.rejects(request, /timed out/);
      assert.deepEqual(readNativeCheckpoint(binding), { request: "published", receipt: "unavailable", report: null, reportConflict: "unknown" });
      const replacement = startNativeReceiver({ sessionFile, attempt: "runtime", send() { throw new Error("must not replay old incarnation"); }, onError(error: Error) { errors.push(error); }, intervalMs: 5 });
      try {
        await replacement.scan();
        const lateReport = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${binding.id} ${binding.incarnation}]\nlate stale` }] };
        await receiver.observe(lateReport); await replacement.observe(lateReport);
        await receiver.observe({ role: "user", content: [{ type: "text", text: dispatched }] });
        assert.deepEqual(readNativeCheckpoint(binding), { request: "published", receipt: "unavailable", report: null, reportConflict: "unknown" });
        replacement.askQuestion({ name: "child", agent: "fixture", question: "Which?" });
        assert.throws(() => preflightNativeCheckpoint(sessionFile, "runtime"), /pending question/);
        await assert.rejects(sendNativeCheckpoint(binding, undefined, 50), /pending question|incarnation changed/);
        assert.match(dispatched, /native-checkpoint/); assert.equal(errors.length, 0);
      } finally { replacement.stop(); }
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("registered native work loses to a fence while receiver admission is delayed", { timeout: 5000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, dispatchSubtreeWork } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver, preflightNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), sent: string[] = [];
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 })); writeFileSync(root, ""); writeFileSync(child, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, reservation = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 });
    const grant = await bindDelegation(reservation, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!;
    let delay = false, entered!: () => void, release!: () => void; const reached = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
    const receiver = startNativeReceiver({ sessionFile: child, attempt: "runtime", send(text: string) { sent.push(text); }, dispatchWork: async fn => { if (delay) { entered(); await gate; } await dispatchSubtreeWork(nested, fn); }, subtreeStop: async () => {}, onError(error: Error) { throw error; }, intervalMs: 10000 });
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi(), abort = new AbortController();
    let pending: Promise<any> | undefined, scan: Promise<void> | undefined;
    try {
      subagentsModule.default(parent.api); map.set("runtime", { id: "runtime", parentSessionId: "parent-id", name: "worker", sessionFile: child, delegationReservation: reservation });
      const tool = parent.registeredTools.find(t => t.name === "subagent_message"), ctx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => root } };
      const send = (message: string) => tool.execute("id", { name: "worker", message, delivery: "native" }, abort.signal, undefined, ctx);
      pending = send("positive"); await receiver.scan(); assert.equal(sent.length, 1); await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] }] }); assert.equal((await pending).details.status, "runtime-observed");
      delay = true; pending = send("late work"); scan = receiver.scan(); await reached;
      const incarnation = preflightNativeSubtreeStop(child, "runtime").incarnation;
      await fenceSubtreeStop(tree, { requestId: "00000000-0000-4000-8000-000000000001", incarnation, ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "reservation", runtimeAttempt: "runtime" }, () => true);
      release(); await scan; await assert.rejects(pending!, /rejected before dispatch.*fence/i); assert.equal(sent.length, 1);
    } finally { release(); abort.abort(); await scan?.catch(() => {}); await pending?.catch(() => {}); receiver.stop(); map.delete("runtime"); rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects subtree preflight for a pending question but permits its correlated reply after fencing", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, dispatchSubtreeWork } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver, preflightNativeSubtreeStop, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), sent: string[] = [];
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 }));
    writeFileSync(root, ""); writeFileSync(child, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 });
    const grant = await bindDelegation(res, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!;
    const receiver = startNativeReceiver({ sessionFile: child, attempt: "runtime", send(text: string) { sent.push(text); }, dispatchWork: fn => dispatchSubtreeWork(nested, fn), subtreeStop: async () => {}, onError(error: Error) { throw error; }, intervalMs: 10000 });
    const abort = new AbortController(); let reply: Promise<any> | undefined;
    try {
      const incarnation = preflightNativeSubtreeStop(child, "runtime").incarnation;
      const q = receiver.askQuestion({ name: "child", agent: "fixture", question: "Which?" });
      assert.throws(() => preflightNativeSubtreeStop(child, "runtime"), /pending question/i);
      assert.equal(JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).version, 1);
      await fenceSubtreeStop(tree, { requestId: "00000000-0000-4000-8000-000000000001", ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "reservation", runtimeAttempt: "runtime", incarnation }, () => true);
      reply = sendNativeMessage({ sessionFile: child, attempt: "runtime", message: "answer", questionId: q.questionId, signal: abort.signal, timeoutMs: 1000 });
      await receiver.scan(); assert.equal(sent.length, 1);
      await receiver.observe({ role: "user", content: [{ type: "text", text: sent[0] }] });
      assert.equal((await reply).status, "runtime-observed");
      const ordinary = sendNativeMessage({ sessionFile: child, attempt: "runtime", message: "new work", signal: abort.signal, timeoutMs: 1000 });
      await receiver.scan(); await assert.rejects(ordinary, /rejected before dispatch.*fence/i); assert.equal(sent.length, 1);
    } finally { abort.abort(); await reply?.catch(() => {}); receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("retains the fence and pending question when a subtree question races publication", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { preflightNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 }));
    writeFileSync(root, ""); writeFileSync(child, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 });
    const grant = await bindDelegation(res, { toolAllowlist: "read" });
    const saved = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT, auto: process.env.PI_SUBAGENT_AUTO_EXIT };
    process.env.PI_SUBAGENT_SESSION = child; process.env.PI_SUBAGENT_ID = "runtime"; process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_AUTO_EXIT = "0";
    const handlers = new Map<string, Function[]>(), tools: any[] = [], parent = createMockExtensionApi(), map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    let sends = 0, question: Promise<any> | undefined; const errors: string[] = [], originalLink = fs.linkSync, originalError = console.error;
    const api = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool(t: any) { tools.push(t); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { sends++; } } as any;
    const ctx = { sessionManager: { getSessionFile: () => child }, ui: { setWidget() {} } }, emit = async (name: string, event: any = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
    try {
      console.error = (...args: any[]) => { errors.push(args.join(" ")); };
      subagentDoneExtension(api); await emit("session_start"); subagentsModule.default(parent.api);
      map.set("runtime", { id: "runtime", parentSessionId: "parent-id", name: "worker", sessionFile: child, delegationReservation: res });
      const ask = tools.find(t => t.name === "ask_question"), stop = parent.registeredTools.find(t => t.name === "subagent_stop"), parentCtx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => root } };
      fs.linkSync = ((from: any, to: any) => { const result = originalLink(from, to); if (String(to).endsWith("/envelope.json") && !question) { process.env.PI_SUBAGENT_TREE_GRANT = grant; question = ask.execute("ask", { question: "Which?" }, undefined, undefined, ctx); } return result; }) as typeof fs.linkSync; syncBuiltinESMExports();
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      await assert.rejects(stop.execute("id", { action: "subtree-stop-request", scope: "tree", name: "worker" }, undefined, undefined, parentCtx), /fence retained|fenced/i);
      await question; assert.equal(sends, 0); assert.throws(() => preflightNativeSubtreeStop(child, "runtime"), /pending question/i);
      const state = JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")); assert.equal(state.version, 3); assert.equal(state.bindings[0].controller, "unavailable");
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      const status = await stop.execute("id", { action: "subtree-stop-status", requestId: state.fence.requestId }, undefined, undefined, parentCtx);
      assert.equal(status.details.participants[0].evidence.request, "published"); assert.equal(status.details.participants[0].evidence.receipt, "failed");
      assert.ok(errors.length > 0);
    } finally {
      fs.linkSync = originalLink; syncBuiltinESMExports(); process.env.PI_SUBAGENT_TREE_GRANT = grant;
      await emit("session_shutdown", { reason: "test" }); map.delete("runtime"); console.error = originalError;
      restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.auto); rmSync(dir, { recursive: true, force: true });
    }
  });
  it("refuses unmanaged, mixed-backend, unsupported and unbound subtree targets without fencing", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 })); writeFileSync(root, ""); writeFileSync(child, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 });
    const savedGrant = process.env.PI_SUBAGENT_TREE_GRANT; delete process.env.PI_SUBAGENT_TREE_GRANT;
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi(), item: any = { id: "runtime", parentSessionId: "parent-id", name: "worker", sessionFile: child, delegationReservation: res };
    let receiver = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, subtreeStop: async () => {}, onError(error: Error) { throw error; } });
    try {
      map.set("runtime", item); subagentsModule.default(parent.api);
      const stop = parent.registeredTools.find(t => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => root } };
      const request = () => stop.execute("id", { name: "worker", action: "subtree-stop-request", scope: "tree" }, undefined, undefined, ctx);
      await assert.rejects(request(), /fence failed or is uncertain/i);
      assert.equal(JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).version, 1);
      await bindDelegation(res, { toolAllowlist: "read" });
      item.cli = "claude"; await assert.rejects(request(), /managed native Pi child/i); delete item.cli;
      delete item.delegationReservation; await assert.rejects(request(), /managed native Pi child/i); item.delegationReservation = res;
      receiver.stop(); receiver = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, onError(error: Error) { throw error; } });
      await assert.rejects(request(), /support|capabilit/i);
      assert.equal(JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).version, 1);
    } finally { map.delete("runtime"); receiver.stop(); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", savedGrant); rmSync(dir, { recursive: true, force: true }); }
  });
  it("leaves subtree acceptance uncertain without replay after receiver stop or replacement", async () => {
    const { startNativeReceiver, preflightNativeSubtreeStop, sendNativeSubtreeStop, readNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const mode of ["stop", "replacement"]) {
      const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child"), rootSession = join(dir, "root"); writeFileSync(sessionFile, ""); writeFileSync(rootSession, "");
      let release!: () => void, entered!: () => void, calls = 0; const gate = new Promise<void>(r => { release = r; }), started = new Promise<void>(r => { entered = r; }), errors: Error[] = [];
      const receiver = startNativeReceiver({ sessionFile, attempt: "runtime", send() {}, subtreeStop: async () => { calls++; entered(); await gate; }, onError(e: Error) { errors.push(e); }, intervalMs: 10000 });
      let replacement: ReturnType<typeof startNativeReceiver> | undefined;
      try {
        const binding = { sessionFile, attempt: "runtime", incarnation: preflightNativeSubtreeStop(sessionFile, "runtime").incarnation, id: "39d260f8-701f-40f5-ae73-9f855e706295", rootSession, reservationAttempt: "reservation" };
        const result = sendNativeSubtreeStop(binding, undefined, 150).then(() => null, (e: Error) => e);
        const scanning = receiver.scan(); await started;
        if (mode === "stop") receiver.stop();
        else replacement = startNativeReceiver({ sessionFile, attempt: "runtime", send() {}, subtreeStop: async () => { calls++; }, onError(e: Error) { errors.push(e); }, intervalMs: 10000 });
        release(); await scanning; const error = await result; assert.ok(error); assert.match(error.message, /timed out|uncertain/i);
        assert.deepEqual(readNativeSubtreeStop(binding), { request: "published", receipt: "unavailable" });
        await replacement?.scan(); assert.equal(calls, 1);
        if (mode === "replacement") assert.ok(errors.some(e => e.message.includes("uncertain")));
      } finally { release(); receiver.stop(); replacement?.stop(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("retains public subtree uncertainty across cancellation, deadline and restart without replay", { timeout: 12000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const mode of ["cancel", "deadline", "replacement"]) {
      const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child");
      mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 3 })); writeFileSync(root, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, reservation = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 }); await bindDelegation(reservation, { toolAllowlist: "read" });
      let entered!: () => void, release!: () => void, calls = 0; const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
      const errors: Error[] = [], receiver = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, subtreeStop: async () => { calls++; entered(); await gate; }, onError(error: Error) { errors.push(error); }, intervalMs: 5 });
      let replacement: ReturnType<typeof startNativeReceiver> | undefined;
      const savedGrant = process.env.PI_SUBAGENT_TREE_GRANT; delete process.env.PI_SUBAGENT_TREE_GRANT;
      const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi(), abort = new AbortController();
      try {
        map.set("runtime", { id: "runtime", parentSessionId: "parent-id", name: "worker", sessionFile: child, delegationReservation: reservation, task: "fixture prompt secret-token" }); subagentsModule.default(parent.api);
        const stop = parent.registeredTools.find(t => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => root } };
        const outcome = stop.execute("id", { name: "worker", action: "subtree-stop-request", scope: "tree" }, abort.signal, undefined, ctx).then(() => null, (error: Error) => error);
        await started;
        if (mode === "cancel") abort.abort();
        if (mode === "replacement") replacement = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, subtreeStop: async () => { calls++; }, onError(error: Error) { errors.push(error); }, intervalMs: 5 });
        const error = await outcome; assert.ok(error); assert.match(error.message, /fence retained/); assert.ok(error.cause instanceof Error);
        receiver.stop(); release();
        if (!replacement) replacement = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, subtreeStop: async () => { calls++; }, onError(error: Error) { errors.push(error); }, intervalMs: 5 });
        await replacement.scan();
        const state = JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")), restarted = createMockExtensionApi(); subagentsModule.default(restarted.api);
        assert.ok(error.message.includes(state.fence.requestId)); assert.match(error.message, /inspect status|no automatic retry/i); assert.doesNotMatch(error.message, /fixture prompt|secret-token/);
        const status = await restarted.registeredTools.find(t => t.name === "subagent_stop").execute("id", { action: "subtree-stop-status", requestId: state.fence.requestId }, undefined, undefined, ctx);
        assert.equal(status.details.fence, "persisted"); assert.equal(status.details.participants[0].active, true);
        assert.deepEqual(status.details.participants[0].evidence, { request: "published", receipt: "unavailable" });
        assert.equal(status.details.participants[0].binding.numericExit, null); assert.equal(calls, 1);
        await assert.rejects(stop.execute("id", { name: "worker", action: "subtree-stop-request", scope: "tree" }, undefined, undefined, ctx), /fence failed or is uncertain/);
        await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "late"), attempt: "late", depth: 1 }), /fenced/);
      } finally { abort.abort(); receiver.stop(); release(); replacement?.stop(); map.delete("runtime"); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", savedGrant); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("retains published subtree uncertainty and cause after accepted receipt persistence failure", async () => {
    const { startNativeReceiver, preflightNativeSubtreeStop, sendNativeSubtreeStop, readNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), child = join(dir, "child"), root = join(dir, "root"); writeFileSync(child, ""); writeFileSync(root, "");
    let calls = 0; const errors: Error[] = [], receiver = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, subtreeStop: async () => { calls++; }, onError(e: Error) { errors.push(e); }, intervalMs: 10000 });
    const originalLink = fs.linkSync; let replacement: ReturnType<typeof startNativeReceiver> | undefined;
    try {
      const binding = { sessionFile: child, attempt: "runtime", incarnation: preflightNativeSubtreeStop(child, "runtime").incarnation, id: "39d260f8-701f-40f5-ae73-9f855e706295", rootSession: root, reservationAttempt: "reservation" };
      fs.linkSync = ((from: any, to: any) => { if (String(to).endsWith("/receipt.json")) throw Object.assign(new Error("injected receipt failure"), { code: "EIO" }); return originalLink(from, to); }) as typeof fs.linkSync; syncBuiltinESMExports();
      const result = sendNativeSubtreeStop(binding, undefined, 150).then(() => null, (e: Error) => e); await receiver.scan();
      const failure = await result; assert.ok(failure); assert.match(failure.message, /timed out|uncertain/); assert.equal(calls, 1);
      assert.ok(errors.some(e => e.cause instanceof Error && (e.cause as NodeJS.ErrnoException).code === "EIO"));
      assert.deepEqual(readNativeSubtreeStop(binding), { request: "published", receipt: "unavailable" });
      fs.linkSync = originalLink; syncBuiltinESMExports(); receiver.stop();
      replacement = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, subtreeStop: async () => { calls++; }, onError(e: Error) { errors.push(e); }, intervalMs: 10000 });
      await replacement.scan(); assert.equal(calls, 1); assert.deepEqual(readNativeSubtreeStop(binding), { request: "published", receipt: "unavailable" });
    } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); receiver.stop(); replacement?.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("requires a unique ready subtree owner and cleans up bus listeners", async () => {
    const { registerSubtreeOwner, notifySubtreeOwner } = await import("../pi-extension/subagents/tree-stop.ts");
    const channels = new Map<string, Set<Function>>();
    const bus = { on(channel: string, fn: Function) { const set = channels.get(channel) ?? new Set(); set.add(fn); channels.set(channel, set); return () => set.delete(fn); }, emit(channel: string, event: any) { for (const fn of channels.get(channel) ?? []) void fn(event); } };
    const input = { requestId: "request", sessionFile: "/tmp/session", attempt: "attempt" };
    await assert.rejects(notifySubtreeOwner(bus, input, undefined, 100), /missing or ambiguous/);
    assert.equal(channels.get("subagents.subtree-stop.response.v1")?.size, 0);
    let calls = 0;
    const first = registerSubtreeOwner(bus, async () => { calls++; });
    const second = registerSubtreeOwner(bus, async () => { calls++; });
    await assert.rejects(notifySubtreeOwner(bus, input, undefined, 100), /missing or ambiguous/);
    assert.equal(calls, 0);
    second(); second();
    await notifySubtreeOwner(bus, input, undefined, 100); assert.equal(calls, 1);
    first(); first();
    assert.equal(channels.get("subagents.subtree-stop.command.v1")?.size, 0);
    assert.equal(channels.get("subagents.subtree-stop.response.v1")?.size, 0);
    const failed = registerSubtreeOwner(bus, async () => { throw new Error("private cause"); });
    try { await assert.rejects(notifySubtreeOwner(bus, input, undefined, 100), /failed or uncertain/); }
    finally { failed(); }
    const duplicateBus = { ...bus, emit(channel: string, event: any) { bus.emit(channel, event); if (event?.kind === "dispatch") bus.emit(channel, event); } };
    let duplicateCalls = 0;
    const unique = registerSubtreeOwner(duplicateBus, async () => { duplicateCalls++; });
    try { await notifySubtreeOwner(duplicateBus, input, undefined, 100); assert.equal(duplicateCalls, 1, "duplicate bus delivery must not start a second owner job"); }
    finally { unique(); }
    let started!: (signal: AbortSignal) => void;
    const active = new Promise<AbortSignal>(resolve => { started = resolve; });
    const close = registerSubtreeOwner(bus, async (_command, signal) => {
      started(signal);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    const pending = notifySubtreeOwner(bus, input, undefined, 100).then(() => null, (e: Error) => e);
    const signal = await active; close(); assert.equal(signal.aborted, true);
    assert.match((await pending)!.message, /failed or uncertain/);
    assert.equal(channels.get("subagents.subtree-stop.response.v1")?.size, 0);
  });
  it("runs public subtree control through real owner, receivers and numeric descendant watchers", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const { openDelegationTree, reserveDelegation, bindDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { recordSubtreePollExit } = await import("../pi-extension/subagents/tree-stop.ts");
    const { sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const { registerName } = await import("../pi-extension/subagents/session.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), grand = join(dir, "grand"), sibling = join(dir, "sibling");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 4, maxDepth: 2, maxTotalLaunches: 6 }));
    for (const p of [root, child, grand, sibling]) writeFileSync(p, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!;
    const target = await reserveDelegation(tree, { childSession: child, attempt: "child-res", depth: 1 });
    const childGrant = await bindDelegation(target, { toolAllowlist: "read,subagent_stop" });
    const childTree = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: childGrant }))!;
    const grandRes = await reserveDelegation(childTree, { childSession: grand, attempt: "grand-res", depth: 2 });
    const grandGrant = await bindDelegation(grandRes, { toolAllowlist: "read" });
    const siblingRes = await reserveDelegation(tree, { childSession: sibling, attempt: "sibling-res", depth: 1 });
    const local = new AsyncLocalStorage<any>(), originalEnv = process.env, key = Symbol.for("pi-subagents/running-children-count"), previousCount = (globalThis as any)[key];
    process.env = new Proxy(originalEnv, { get(target, prop, receiver) { const state = local.getStore(); if (state && typeof prop === "string" && prop in state.env) return state.env[prop]; return Reflect.get(target, prop, receiver); } });
    const busHandlers = new Map<string, Set<Function>>();
    const bus = { on(channel: string, fn: Function) { const scope = local.getStore(), wrapped = (value: any) => local.run(scope, () => fn(value)); const handlers = busHandlers.get(channel) ?? new Set(); handlers.add(wrapped); busHandlers.set(channel, handlers); return () => handlers.delete(wrapped); }, emit(channel: string, value: any) { for (const fn of busHandlers.get(channel) ?? []) void fn(value); } };
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const scopes = { root: { env: { PI_SUBAGENT_TREE_GRANT: undefined, PI_SUBAGENT_SESSION: root, PI_SUBAGENT_ID: "root-runtime", PI_SUBAGENT_AUTO_EXIT: "0", PI_SUBAGENT_ACTIVITY_FILE: undefined }, id: "root-id" }, child: { env: { PI_SUBAGENT_TREE_GRANT: childGrant, PI_SUBAGENT_SESSION: child, PI_SUBAGENT_ID: "child-runtime", PI_SUBAGENT_AUTO_EXIT: "0", PI_SUBAGENT_ACTIVITY_FILE: undefined }, id: "child-id" }, grand: { env: { PI_SUBAGENT_TREE_GRANT: grandGrant, PI_SUBAGENT_SESSION: grand, PI_SUBAGENT_ID: "grand-runtime", PI_SUBAGENT_AUTO_EXIT: "0", PI_SUBAGENT_ACTIVITY_FILE: undefined }, id: "grand-id" } };
    const deferred = () => { let resolve!: (v?: any) => void; const promise = new Promise<any>(r => { resolve = r; }); return { promise, resolve }; };
    const wait = async (p: Promise<any>, label: string) => { let timer: ReturnType<typeof setTimeout>; try { return await Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), 5000); })]); } finally { clearTimeout(timer!); } };
    const makeAgent = (scope: any, sessionFile: string, owner: boolean) => {
      const handlers = new Map<string, Function[]>(), mock = createMockExtensionApi(), guidance = deferred(), exit = deferred(), messages: string[] = [];
      const ctx = { sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => scope.id }, ui: { setWidget() {} }, isIdle: () => true, shutdown: () => exit.resolve() };
      mock.api.on = (name: string, fn: Function) => { handlers.set(name, [...(handlers.get(name) ?? []), fn]); };
      mock.api.sendUserMessage = (text: string) => { messages.push(text); guidance.resolve(text); }; if (owner) mock.api.events = bus;
      const emit = (name: string, event: any = {}) => local.run(scope, async () => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); });
      local.run(scope, () => { if (owner) subagentsModule.default(mock.api); subagentDoneExtension(mock.api); });
      return { mock, ctx, emit, guidance, exit, messages };
    };
    const parent = createMockExtensionApi(); local.run(scopes.root, () => subagentsModule.default(parent.api));
    const a = makeAgent(scopes.child, child, true), b = makeAgent(scopes.grand, grand, false);
    const ctrl = new AbortController();
    const running = (id: string, parentSessionId: string, name: string, sessionFile: string, reservation: any) => ({ id, parentSessionId, name, sessionFile, delegationReservation: reservation, onePhase: true, task: "fixture", surface: "fake", startTime: Date.now(), abortController: ctrl });
    const childRunning = running("child-runtime", "root-id", "target", child, target), grandRunning = running("grand-runtime", "child-id", "grand", grand, grandRes), siblingRunning = running("sibling-runtime", "root-id", "sibling", sibling, siblingRes);
    const watch = (item: any, exit: Promise<any>) => {
      const current = () => map.get(item.id) === item;
      const poll = recordSubtreePollExit(async () => {
        await new Promise<void>((resolve, reject) => {
          const aborted = () => { ctrl.signal.removeEventListener("abort", aborted); reject(new Error("test watcher cancelled")); };
          if (ctrl.signal.aborted) { aborted(); return; }
          ctrl.signal.addEventListener("abort", aborted, { once: true });
          void exit.then(() => { ctrl.signal.removeEventListener("abort", aborted); resolve(); });
        });
        return { completionEvidence: "exit-probe", exitCode: 0 };
      }, item, ctrl.signal, current);
      return watchSubagent(item, ctrl.signal, { getExitProbe: () => () => 0, getModuleAbortSignal: () => ctrl.signal, pollForExit: poll, observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }), closeSurface() {}, isCurrent: current, remove(id: string) { assert.equal(map.get(id), item); map.delete(id); }, release() {} });
    };
    let childWatch: Promise<any> | undefined, grandWatch: Promise<any> | undefined;
    try {
      await a.emit("session_start"); await b.emit("session_start");
      map.set(childRunning.id, childRunning); map.set(grandRunning.id, grandRunning); map.set(siblingRunning.id, siblingRunning);
      // Each fake process sees the count of its own actual map entries, not the parent's entries.
      (globalThis as any)[key] = () => [...map.values()].filter(r => r.parentSessionId === local.getStore()?.id).length;
      childWatch = watch(childRunning, a.exit.promise); grandWatch = watch(grandRunning, b.exit.promise);
      registerName(join(dir, "artifacts", "root-id"), "target-alias", { sessionFile: child });
      const stop = parent.registeredTools.find(t => t.name === "subagent_stop"), parentCtx = { sessionManager: { getSessionId: () => "root-id", getSessionFile: () => root, getSessionDir: () => dir } };
      const call = (params: any) => local.run(scopes.root, () => stop.execute("id", params, undefined, undefined, parentCtx));
      const accepted = await wait(call({ name: "target", action: "subtree-stop-request", scope: "tree" }), "public request");
      const requestId = accepted.details.requestId;
      const guidanceGrand = await wait(b.guidance.promise, "grandchild checkpoint");
      await assert.rejects(sendNativeMessage({ sessionFile: child, attempt: "child-runtime", message: "new work", timeoutMs: 2000 }), /rejected before dispatch.*fence/i);
      assert.equal(a.messages.length, 0, "fenced ordinary work was not sent to the SDK");
      const messageTool = parent.registeredTools.find(t => t.name === "subagent_message");
      await assert.rejects(local.run(scopes.root, () => messageTool.execute("id", { name: "target", message: "ordinary native work" }, undefined, undefined, parentCtx)), /rejected.*fence/i);
      await assert.rejects(local.run(scopes.root, () => messageTool.execute("id", { name: "target-alias", message: "follow up" }, undefined, undefined, parentCtx)), /rejected.*fence/i);
      const completeCheckpoint = async (agent: any, file: string, text: string) => {
        const id = /^\[native-checkpoint (.+?)\]/.exec(text)![1], incarnation = JSON.parse(readFileSync(join(`${file}.native-messaging`, "current.json"), "utf8")).incarnation;
        await agent.emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } });
        await agent.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${id} ${incarnation}]\ncheckpoint` }] } });
        await agent.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
      };
      let status = await call({ action: "subtree-stop-status", requestId });
      assert.equal(status.details.participants.find((p: any) => p.reservationAttempt === "grand-res").binding.numericExit, null);
      assert.equal(map.has("child-runtime"), true); assert.equal(map.has("sibling-runtime"), true);
      await completeCheckpoint(b, grand, guidanceGrand);
      const grandResult = await wait(grandWatch, "grandchild numeric watcher"); assert.equal(grandResult.reportedExitCode, 0);
      const guidanceChild = await wait(a.guidance.promise, "child checkpoint after descendant exit");
      status = await call({ action: "subtree-stop-status", requestId });
      assert.equal(status.details.participants.find((p: any) => p.reservationAttempt === "grand-res").binding.numericExit, 0);
      assert.equal(status.details.participants.find((p: any) => p.reservationAttempt === "child-res").binding.numericExit, null);
      assert.equal(map.has("sibling-runtime"), true);
      await completeCheckpoint(a, child, guidanceChild);
      assert.equal((await wait(childWatch, "child numeric watcher")).reportedExitCode, 0);
      status = await call({ action: "subtree-stop-status", requestId });
      assert.deepEqual(status.details.participants.map((p: any) => p.binding.numericExit), [0, 0]);
      assert.equal(map.has("sibling-runtime"), true); assert.equal(map.has("child-runtime"), false);
      await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "late"), attempt: "late", depth: 1 }), /fenced/);
    } finally {
      ctrl.abort(); map.delete(childRunning.id); map.delete(grandRunning.id); map.delete(siblingRunning.id);
      await Promise.allSettled([childWatch, grandWatch].filter(Boolean) as Promise<any>[]);
      await b.emit("session_shutdown", { reason: "test" }); await a.emit("session_shutdown", { reason: "test" });
      if (previousCount === undefined) delete (globalThis as any)[key]; else (globalThis as any)[key] = previousCount;
      process.env = originalEnv; rmSync(dir, { recursive: true, force: true });
    }
  });
  it("retains uncertainty when a registered owner encounters a mixed-backend descendant", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { notifySubtreeOwner } = await import("../pi-extension/subagents/tree-stop.ts");
    const { startNativeReceiver, preflightNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), grand = join(dir, "grand"), other = join(dir, "other");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 4, maxDepth: 2, maxTotalLaunches: 4 })); for (const p of [root, child, grand, other]) writeFileSync(p, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "child-res", depth: 1 });
    const grant = await bindDelegation(res, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!;
    const grandRes = await reserveDelegation(nested, { childSession: grand, attempt: "grand-res", depth: 2 }); await bindDelegation(grandRes, { toolAllowlist: "read" });
    const otherRes = await reserveDelegation(nested, { childSession: other, attempt: "other-res", depth: 2 }); await bindDelegation(otherRes, { toolAllowlist: "read" });
    let accepts = 0; const childReceiver = startNativeReceiver({ sessionFile: child, attempt: "child-runtime", send() {}, subtreeStop: async () => {}, onError(e: Error) { throw e; }, intervalMs: 10000 });
    const grandReceiver = startNativeReceiver({ sessionFile: grand, attempt: "grand-runtime", send() {}, subtreeStop: async () => { accepts++; }, onError(e: Error) { throw e; }, intervalMs: 5 });
    const requestId = "39d260f8-701f-40f5-ae73-9f855e706295", incarnation = preflightNativeSubtreeStop(child, "child-runtime").incarnation;
    await fenceSubtreeStop(tree, { requestId, ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "child-res", runtimeAttempt: "child-runtime", incarnation }, () => true);
    const saved = { grant: process.env.PI_SUBAGENT_TREE_GRANT, id: process.env.PI_SUBAGENT_ID }, map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, mock = createMockExtensionApi(), handlers = new Map<string, Function[]>(), channels = new Map<string, Set<Function>>();
    const bus = { on(channel: string, fn: Function) { const set = channels.get(channel) ?? new Set(); set.add(fn); channels.set(channel, set); return () => set.delete(fn); }, emit(channel: string, value: any) { for (const fn of channels.get(channel) ?? []) void fn(value); } };
    process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_ID = "child-runtime"; mock.api.events = bus; mock.api.on = (name: string, fn: Function) => handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    const ctx = { sessionManager: { getSessionFile: () => child, getSessionId: () => "child-id" }, ui: { setWidget() {} } };
    const emit = async (name: string) => { for (const fn of handlers.get(name) ?? []) await fn({}, ctx); };
    try {
      subagentsModule.default(mock.api); await emit("session_start");
      map.set("grand-runtime", { id: "grand-runtime", parentSessionId: "child-id", name: "grand", sessionFile: grand, delegationReservation: grandRes });
      map.set("other-runtime", { id: "other-runtime", parentSessionId: "child-id", name: "other", sessionFile: other, cli: "claude", delegationReservation: otherRes });
      await assert.rejects(notifySubtreeOwner(bus, { requestId, sessionFile: child, attempt: "child-runtime" }, undefined, 1000), /failed or uncertain/);
      const snapshot = await subtreeStopSnapshot(tree, requestId); assert.deepEqual(snapshot.activeAttempts, ["child-res", "grand-res", "other-res"]); assert.equal(snapshot.bindings.length, 2); assert.ok(snapshot.bindings.every(b => b.numericExit === null)); assert.equal(accepts, 1);
      const parent = createMockExtensionApi(); subagentsModule.default(parent.api); const stop = parent.registeredTools.find(t => t.name === "subagent_stop"), rootCtx = { sessionManager: { getSessionFile: () => root, getSessionId: () => "root-id" } };
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      const status = await stop.execute("id", { action: "subtree-stop-status", requestId }, undefined, undefined, rootCtx); process.env.PI_SUBAGENT_TREE_GRANT = grant;
      assert.equal(status.details.participants.find((p: any) => p.reservationAttempt === "grand-res").evidence.receipt, "runtime-observed"); assert.equal(status.details.participants.find((p: any) => p.reservationAttempt === "other-res").binding, null); assert.equal(status.details.participants.find((p: any) => p.reservationAttempt === "child-res").binding.shutdown, "none");
      await emit("session_shutdown"); await emit("session_start"); assert.equal(accepts, 1, "owner restart must not replay accepted work");
    } finally { grandReceiver.stop(); childReceiver.stop(); map.delete("grand-runtime"); map.delete("other-runtime"); await emit("session_shutdown"); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); restoreEnvVar("PI_SUBAGENT_ID", saved.id); rmSync(dir, { recursive: true, force: true }); }
  });
  it("closes a pending registered owner without dispatching a later descendant", { timeout: 5000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { notifySubtreeOwner } = await import("../pi-extension/subagents/tree-stop.ts");
    const { startNativeReceiver, preflightNativeSubtreeStop, readNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), first = join(dir, "first"), second = join(dir, "second");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 4, maxDepth: 2, maxTotalLaunches: 4 })); for (const p of [root, child, first, second]) writeFileSync(p, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, target = await reserveDelegation(tree, { childSession: child, attempt: "target", depth: 1 }), grant = await bindDelegation(target, { toolAllowlist: "read" });
    const nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!, a = await reserveDelegation(nested, { childSession: first, attempt: "first", depth: 2 }), b = await reserveDelegation(nested, { childSession: second, attempt: "second", depth: 2 }); await bindDelegation(a, { toolAllowlist: "read" }); await bindDelegation(b, { toolAllowlist: "read" });
    let entered!: () => void, release!: () => void, finished!: () => void, calls = 0, replacementCalls = 0, shutdownCalls = 0; const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; }), completed = new Promise<void>(r => { finished = r; });
    const receiver = startNativeReceiver({ sessionFile: first, attempt: "first-runtime", send() {}, subtreeStop: async () => { calls++; entered(); await gate; finished(); }, onError() {}, intervalMs: 5 });
    let replacement: ReturnType<typeof startNativeReceiver> | undefined, later: ReturnType<typeof startNativeReceiver> | undefined;
    const requestId = "39d260f8-701f-40f5-ae73-9f855e706295", incarnation = preflightNativeSubtreeStop(first, "first-runtime").incarnation;
    await fenceSubtreeStop(tree, { requestId, ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "target", runtimeAttempt: "child-runtime", incarnation: "b5b493a1-05de-44ff-b103-a8dd9e7e1b53" }, () => true);
    const saved = { grant: process.env.PI_SUBAGENT_TREE_GRANT, id: process.env.PI_SUBAGENT_ID }, map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, mock = createMockExtensionApi(), handlers = new Map<string, Function[]>(), channels = new Map<string, Set<Function>>();
    const events: { channel: string; value: any }[] = [];
    const bus = { on(channel: string, fn: Function) { const set = channels.get(channel) ?? new Set(); set.add(fn); channels.set(channel, set); return () => set.delete(fn); }, emit(channel: string, value: any) { events.push({ channel, value }); for (const fn of channels.get(channel) ?? []) void fn(value); } };
    process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_ID = "child-runtime"; mock.api.events = bus; mock.api.on = (n: string, fn: Function) => handlers.set(n, [...(handlers.get(n) ?? []), fn]);
    const ctx = { sessionManager: { getSessionFile: () => child, getSessionId: () => "child-id" }, ui: { setWidget() {} }, shutdown() { shutdownCalls++; } }, emit = async (n: string) => { for (const fn of handlers.get(n) ?? []) await fn({}, ctx); };
    try {
      subagentsModule.default(mock.api); await emit("session_start"); map.set("first-runtime", { id: "first-runtime", parentSessionId: "child-id", name: "first", sessionFile: first, delegationReservation: a }); map.set("second-runtime", { id: "second-runtime", parentSessionId: "child-id", name: "second", sessionFile: second, delegationReservation: b });
      const pending = notifySubtreeOwner(bus, { requestId, sessionFile: child, attempt: "child-runtime" }, undefined, 500).then(() => null, (e: Error) => e); await started;
      const command = events.find(e => e.value.kind === "dispatch")!.value, before = await subtreeStopSnapshot(tree, requestId);
      receiver.stop(); replacement = startNativeReceiver({ sessionFile: first, attempt: "first-runtime", send() {}, subtreeStop: async () => { replacementCalls++; }, onError() {}, intervalMs: 10000 }); later = startNativeReceiver({ sessionFile: second, attempt: "second-runtime", send() {}, subtreeStop: async () => { replacementCalls++; }, onError() {}, intervalMs: 10000 });
      const oldFirst = map.get("first-runtime"), oldSecond = map.get("second-runtime"); map.set("first-runtime", { ...oldFirst }); map.set("second-runtime", { ...oldSecond }); assert.notEqual(map.get("first-runtime"), oldFirst); assert.notEqual(map.get("second-runtime"), oldSecond);
      await emit("session_start"); bus.emit("subagents.subtree-stop.command.v1", command); bus.emit("subagents.subtree-stop.command.v1", command);
      release(); await completed; const failure = await pending; assert.ok(failure); assert.match(failure.message, /uncertain/); await replacement.scan(); await later.scan();
      const state = await subtreeStopSnapshot(tree, requestId); assert.deepEqual(state, before); assert.deepEqual(state.activeAttempts, ["target", "first", "second"]); assert.equal(state.bindings.length, 2); assert.equal(state.bindings.find(x => x.reservationAttempt === "target")!.shutdown, "none"); assert.ok(state.bindings.every(x => x.numericExit === null));
      assert.deepEqual(readNativeSubtreeStop({ sessionFile: first, attempt: "first-runtime", incarnation, id: requestId, rootSession: root, reservationAttempt: "first" }), { request: "published", receipt: "unavailable" }); assert.equal(calls, 1); assert.equal(replacementCalls, 0); assert.equal(shutdownCalls, 0);
      assert.equal(events.filter(e => e.value.id === command.id && e.value.status === "accepted").length, 0); assert.equal(channels.get("subagents.subtree-stop.response.v1")?.size, 0);
    } finally { release(); receiver.stop(); replacement?.stop(); later?.stop(); map.delete("first-runtime"); map.delete("second-runtime"); await emit("session_shutdown"); assert.equal(channels.get("subagents.subtree-stop.command.v1")?.size, 0); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); restoreEnvVar("PI_SUBAGENT_ID", saved.id); rmSync(dir, { recursive: true, force: true }); }
  });
  it("correction1 stops registered owner dispatch after its receiver incarnation changes", { timeout: 5000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts"); const { notifySubtreeOwner } = await import("../pi-extension/subagents/tree-stop.ts"); const { startNativeReceiver, preflightNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), first = join(dir, "first"), second = join(dir, "second"); mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 4, maxDepth: 2, maxTotalLaunches: 4 })); for (const p of [root, child, first, second]) writeFileSync(p, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, target = await reserveDelegation(tree, { childSession: child, attempt: "target", depth: 1 }), grant = await bindDelegation(target, { toolAllowlist: "read" }), nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!, a = await reserveDelegation(nested, { childSession: first, attempt: "first", depth: 2 }), b = await reserveDelegation(nested, { childSession: second, attempt: "second", depth: 2 }); await bindDelegation(a, { toolAllowlist: "read" }); await bindDelegation(b, { toolAllowlist: "read" });
    let entered!: () => void, release!: () => void, secondCalls = 0; const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
    const ownerReceiver = startNativeReceiver({ sessionFile: child, attempt: "child-runtime", send() {}, subtreeStop: async () => {}, onError() {} }), firstReceiver = startNativeReceiver({ sessionFile: first, attempt: "first-runtime", send() {}, subtreeStop: async () => { entered(); await gate; }, onError() {}, intervalMs: 5 }), secondReceiver = startNativeReceiver({ sessionFile: second, attempt: "second-runtime", send() {}, subtreeStop: async () => { secondCalls++; }, onError() {}, intervalMs: 5 }); let replacement: ReturnType<typeof startNativeReceiver> | undefined;
    const requestId = "39d260f8-701f-40f5-ae73-9f855e706295", incarnation = preflightNativeSubtreeStop(child, "child-runtime").incarnation; await fenceSubtreeStop(tree, { requestId, ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "target", runtimeAttempt: "child-runtime", incarnation }, () => true);
    const saved = { grant: process.env.PI_SUBAGENT_TREE_GRANT, id: process.env.PI_SUBAGENT_ID }, map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, mock = createMockExtensionApi(), handlers = new Map<string, Function[]>(), channels = new Map<string, Set<Function>>(); const bus = { on(n: string, fn: Function) { const s = channels.get(n) ?? new Set(); s.add(fn); channels.set(n, s); return () => s.delete(fn); }, emit(n: string, v: any) { for (const fn of channels.get(n) ?? []) void fn(v); } };
    process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_ID = "child-runtime"; mock.api.events = bus; mock.api.on = (n: string, fn: Function) => handlers.set(n, [...(handlers.get(n) ?? []), fn]); const ctx = { sessionManager: { getSessionFile: () => child, getSessionId: () => "child-id" }, ui: { setWidget() {} } }, emit = async (n: string) => { for (const fn of handlers.get(n) ?? []) await fn({}, ctx); };
    try { subagentsModule.default(mock.api); await emit("session_start"); map.set("first-runtime", { id: "first-runtime", parentSessionId: "child-id", sessionFile: first, delegationReservation: a }); map.set("second-runtime", { id: "second-runtime", parentSessionId: "child-id", sessionFile: second, delegationReservation: b });
      const pending = notifySubtreeOwner(bus, { requestId, sessionFile: child, attempt: "child-runtime", current: () => preflightNativeSubtreeStop(child, "child-runtime").incarnation === incarnation }, undefined, 1500).then(() => null, (e: Error) => e); await started;
      replacement = startNativeReceiver({ sessionFile: child, attempt: "child-runtime", send() {}, subtreeStop: async () => {}, onError() {} }); release(); const failure = await pending; assert.ok(failure); assert.match(failure.message, /uncertain/); const state = await subtreeStopSnapshot(tree, requestId); assert.equal(state.bindings.some(x => x.reservationAttempt === "second"), false); assert.equal(secondCalls, 0);
    } finally { release(); ownerReceiver.stop(); firstReceiver.stop(); secondReceiver.stop(); replacement?.stop(); map.delete("first-runtime"); map.delete("second-runtime"); await emit("session_shutdown"); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); restoreEnvVar("PI_SUBAGENT_ID", saved.id); rmSync(dir, { recursive: true, force: true }); }
  });
  it("persists owner bridge failure without dispatching or replaying subtree work", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), grand = join(dir, "grand");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 3, maxDepth: 2, maxTotalLaunches: 5 }));
    for (const p of [root, child, grand]) writeFileSync(p, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, reservation = await reserveDelegation(tree, { childSession: child, attempt: "child-res", depth: 1 });
    const grant = await bindDelegation(reservation, { toolAllowlist: "read" });
    const nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!;
    await reserveDelegation(nested, { childSession: grand, attempt: "grand-res", depth: 2 });
    const saved = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT, auto: process.env.PI_SUBAGENT_AUTO_EXIT };
    process.env.PI_SUBAGENT_SESSION = child; process.env.PI_SUBAGENT_ID = "child-runtime"; process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_AUTO_EXIT = "0";
    const handlers = new Map<string, Function[]>(), parent = createMockExtensionApi(), messages: string[] = [];
    const ctx = { sessionManager: { getSessionFile: () => child }, ui: { setWidget() {} }, isIdle: () => true, shutdown() { throw new Error("unexpected shutdown"); } };
    const api = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { messages.push(text); } } as any;
    const emit = async (name: string, event: any = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, errors: string[] = [], originalError = console.error;
    try {
      console.error = (...args: any[]) => { errors.push(args.join(" ")); };
      subagentDoneExtension(api); await emit("session_start"); subagentsModule.default(parent.api);
      map.set("child-runtime", { id: "child-runtime", name: "target", parentSessionId: "parent-id", sessionFile: child, delegationReservation: reservation, surface: "fake", task: "fixture", startTime: Date.now() });
      const tool = parent.registeredTools.find(t => t.name === "subagent_stop"), parentCtx = { sessionManager: { getSessionFile: () => root, getSessionId: () => "parent-id" } };
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      const request = tool.execute("id", { name: "target", action: "subtree-stop-request", scope: "tree" }, undefined, undefined, parentCtx);
      process.env.PI_SUBAGENT_TREE_GRANT = grant;
      const result = await request, id = result.details.requestId, deadline = Date.now() + 3000;
      let snapshot = await subtreeStopSnapshot(tree, id);
      while (snapshot.bindings[0].controller !== "failed") {
        if (Date.now() >= deadline) throw new Error("owner failure not durably recorded");
        await new Promise(resolve => setTimeout(resolve, 10)); snapshot = await subtreeStopSnapshot(tree, id);
      }
      assert.deepEqual(snapshot.activeAttempts, ["child-res", "grand-res"]);
      assert.equal(snapshot.bindings[0].checkpointId, null); assert.equal(snapshot.bindings[0].shutdown, "none"); assert.deepEqual(messages, []);
      assert.ok(errors.some(line => line.includes("Subtree stop controller failed")));
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      await assert.rejects(tool.execute("id", { name: "target", action: "subtree-stop-request", scope: "tree" }, undefined, undefined, parentCtx), /fence failed or is uncertain/i);
      process.env.PI_SUBAGENT_TREE_GRANT = grant;
      assert.deepEqual(messages, []);
    } finally {
      await emit("session_shutdown", { reason: "test" }); map.delete("child-runtime"); console.error = originalError;
      restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.auto); rmSync(dir, { recursive: true, force: true });
    }
  });
  it("reports safe request and participant context for a real owner bridge storage failure", { timeout: 6000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const code of ["EIO", "SDK-secret-code"]) {
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), grand = join(dir, "grand");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 3, maxDepth: 2, maxTotalLaunches: 4 })); for (const p of [root, child, grand]) writeFileSync(p, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, reservation = await reserveDelegation(tree, { childSession: child, attempt: "child-res", depth: 1 }), grant = await bindDelegation(reservation, { toolAllowlist: "read" });
    const nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!, grandRes = await reserveDelegation(nested, { childSession: grand, attempt: "grand-res", depth: 2 }); await bindDelegation(grandRes, { toolAllowlist: "read" });
    const saved = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT, auto: process.env.PI_SUBAGENT_AUTO_EXIT }, originalRename = fs.renameSync, originalError = console.error;
    process.env.PI_SUBAGENT_SESSION = child; process.env.PI_SUBAGENT_ID = "child-runtime"; process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_AUTO_EXIT = "0";
    const handlers = new Map<string, Function[]>(), ownerHandlers = new Map<string, Function[]>(), channels = new Map<string, Set<Function>>(), errors: string[] = [], messages: string[] = []; let injected = 0, received = 0, shutdown = 0;
    const bus = { on(channel: string, fn: Function) { const set = channels.get(channel) ?? new Set(); set.add(fn); channels.set(channel, set); return () => set.delete(fn); }, emit(channel: string, value: any) {
      if (value.kind === "dispatch") { fs.renameSync = ((from: any, to: any) => { if (String(to) === join(tree.directory, "state.json")) { injected++; fs.renameSync = originalRename; syncBuiltinESMExports(); throw Object.assign(new Error("fixture prompt credential SDK-secret"), { code }); } return originalRename(from, to); }) as typeof fs.renameSync; syncBuiltinESMExports(); }
      for (const fn of channels.get(channel) ?? []) void fn(value);
    } };
    const ctx = { sessionManager: { getSessionFile: () => child, getSessionId: () => "child-id" }, ui: { setWidget() {} }, isIdle: () => true, shutdown() { shutdown++; } };
    const api = { events: bus, on(n: string, fn: Function) { handlers.set(n, [...(handlers.get(n) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { messages.push(text); } } as any;
    const owner = createMockExtensionApi(), parent = createMockExtensionApi(), map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    owner.api.events = bus; owner.api.on = (n: string, fn: Function) => ownerHandlers.set(n, [...(ownerHandlers.get(n) ?? []), fn]);
    const emit = async (set: Map<string, Function[]>, name: string) => { for (const fn of set.get(name) ?? []) await fn({}, ctx); };
    const receiver = startNativeReceiver({ sessionFile: grand, attempt: "grand-runtime", send() {}, subtreeStop: async () => { received++; }, onError() {}, intervalMs: 5 });
    try {
      console.error = (...args: any[]) => { errors.push(args.join(" ")); };
      subagentDoneExtension(api); subagentsModule.default(owner.api); subagentsModule.default(parent.api); await emit(ownerHandlers, "session_start"); await emit(handlers, "session_start");
      map.set("child-runtime", { id: "child-runtime", name: "target", parentSessionId: "parent-id", sessionFile: child, delegationReservation: reservation, task: "fixture prompt credential SDK-secret" });
      map.set("grand-runtime", { id: "grand-runtime", name: "grand", parentSessionId: "child-id", sessionFile: grand, delegationReservation: grandRes });
      const stop = parent.registeredTools.find(t => t.name === "subagent_stop"), parentCtx = { sessionManager: { getSessionFile: () => root, getSessionId: () => "parent-id" } };
      delete process.env.PI_SUBAGENT_TREE_GRANT; const pending = stop.execute("id", { action: "subtree-stop-request", name: "target", scope: "tree" }, undefined, undefined, parentCtx); process.env.PI_SUBAGENT_TREE_GRANT = grant;
      const result = await pending, id = result.details.requestId, deadline = Date.now() + 3000; let snapshot = await subtreeStopSnapshot(tree, id);
      while (snapshot.bindings[0].controller !== "failed" || !errors.length) { if (Date.now() >= deadline) throw new Error("bridge failure not reported"); await new Promise(r => setTimeout(r, 10)); snapshot = await subtreeStopSnapshot(tree, id); }
      const diagnostic = errors.join("\n"); assert.equal(injected, 1); assert.match(diagnostic, /Subtree stop controller failed or uncertain; fence retained/); assert.ok(diagnostic.includes(`request ${id}, participant child-res`)); if (code === "EIO") assert.match(diagnostic, /EIO/); else assert.doesNotMatch(diagnostic, /EIO/); assert.doesNotMatch(diagnostic, /fixture prompt|credential|SDK-secret/);
      assert.deepEqual(snapshot.activeAttempts, ["child-res", "grand-res"]); assert.equal(snapshot.bindings.length, 1); assert.equal(snapshot.bindings[0].shutdown, "none"); assert.equal(received, 0); assert.equal(shutdown, 0); assert.deepEqual(messages, []);
    } finally {
      fs.renameSync = originalRename; syncBuiltinESMExports(); receiver.stop(); await emit(handlers, "session_shutdown"); await emit(ownerHandlers, "session_shutdown"); map.delete("child-runtime"); map.delete("grand-runtime"); console.error = originalError;
      restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.auto); rmSync(dir, { recursive: true, force: true });
    }
    }
  });
  it("requests a fenced leaf checkpoint and guarded shutdown through the registered public action", async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation } = await import("../pi-extension/subagents/delegation-limits.ts");
    for (const mode of ["shutdown", "shutdown-enabled", "replaced-context"]) {
    const dir = realpathSync(createTestDir()), parentFile = join(dir, "parent"), sessionFile = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 2, maxTotalLaunches: 4 }));
    writeFileSync(parentFile, ""); writeFileSync(sessionFile, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: parentFile }))!;
    const reservation = await reserveDelegation(tree, { childSession: sessionFile, attempt: "leaf-reservation", depth: 1 });
    const grant = await bindDelegation(reservation, { toolAllowlist: "read" });
    const old = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT, auto: process.env.PI_SUBAGENT_AUTO_EXIT };
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "leaf-runtime"; process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_AUTO_EXIT = mode === "shutdown-enabled" ? "1" : "0";
    const handlers = new Map<string, Function[]>(), tools: any[] = [], emit = async (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) await fn(...args); };
    let guidance = "", delivered!: () => void, stopped!: () => void, idleObserved!: () => void, staleObserved!: () => void, shutdownCalls = 0, idle = true;
    const idleCheck = new Promise<void>(r => { idleObserved = r; }), staleError = new Promise<void>(r => { staleObserved = r; }), originalError = console.error;
    const sent = new Promise<void>(r => { delivered = r; }), shutdown = new Promise<void>(r => { stopped = r; });
    const childCtx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} }, isIdle: () => { if (!idle) idleObserved(); return idle; }, shutdown: () => { shutdownCalls++; stopped(); } };
    const childApi = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool(tool: any) { tools.push(tool); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string, _options: any) { if (text.startsWith("[native-checkpoint ")) { guidance = text; delivered(); } else void emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } }); } } as any;
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi();
    const countKey = Symbol.for("pi-subagents/running-children-count"), previousCount = (globalThis as any)[countKey];
    try {
      console.error = (...args: any[]) => { if (args.join(" ").includes("Subtree shutdown invocation failed or uncertain")) staleObserved(); };
      subagentDoneExtension(childApi); await emit("session_start", {}, childCtx); assert.deepEqual(tools.map(t => t.name), ["ask_question"]); subagentsModule.default(parent.api);
      // Parent and leaf are faked in one process; the leaf has its own empty child map in production.
      (globalThis as any)[countKey] = () => 0;
      map.set("leaf-runtime", { id: "leaf-runtime", parentSessionId: "parent-id", name: "leaf", task: "fixture", surface: "fake", startTime: Date.now(), onePhase: true, sessionFile, delegationReservation: reservation, abortController: new AbortController() });
      const tool = parent.registeredTools.find((t: any) => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => parentFile } };
      delete process.env.PI_SUBAGENT_TREE_GRANT;
      const request = tool.execute("id", { name: "leaf", action: "subtree-stop-request", scope: "tree" }, undefined, undefined, ctx);
      process.env.PI_SUBAGENT_TREE_GRANT = grant;
      const accepted = await request; assert.equal(accepted.details.receipt, "runtime-observed");
      await Promise.race([sent, new Promise((_, reject) => setTimeout(() => reject(new Error("checkpoint not delivered")), 3000))]);
      const checkpointId = /^\[native-checkpoint (.+?)\]/.exec(guidance)![1];
      const incarnation = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, "current.json"), "utf8")).incarnation;
      await emit("message_end", { message: { role: "user", content: [{ type: "text", text: guidance }] } });
      await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${checkpointId} ${incarnation}]\nleaf checkpoint` }] } });
      const status = async () => { delete process.env.PI_SUBAGENT_TREE_GRANT; try { return await tool.execute("id", { action: "subtree-stop-status", requestId: accepted.details.requestId }, undefined, undefined, ctx); } finally { process.env.PI_SUBAGENT_TREE_GRANT = grant; } };
      let checkpoint = (await status()).details.participants[0].checkpoint; assert.equal(checkpoint.report, "leaf checkpoint"); assert.equal(checkpoint.reportConflict, "unknown");
      const originalLink = fs.linkSync;
      try {
        fs.linkSync = ((from: any, to: any) => { if (String(to).endsWith("/report-conflict.json")) throw new Error("fixture conflict failure"); return originalLink(from, to); }) as typeof fs.linkSync; syncBuiltinESMExports();
        await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${checkpointId} ${incarnation}]\nconflict` }] } });
      } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); }
      checkpoint = (await status()).details.participants[0].checkpoint; assert.equal(checkpoint.report, "leaf checkpoint"); assert.equal(checkpoint.reportConflict, "unknown");
      await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${checkpointId} ${incarnation}]\nconflict` }] } });
      checkpoint = (await status()).details.participants[0].checkpoint; assert.equal(checkpoint.report, "leaf checkpoint"); assert.equal(checkpoint.reportConflict, "confirmed");
      const store = join(`${sessionFile}.native-messaging`, incarnation), slot = readdirSync(store).map(n => join(store, n)).find(p => existsSync(join(p, "envelope.json")) && JSON.parse(readFileSync(join(p, "envelope.json"), "utf8")).id === checkpointId)!;
      const conflictPath = join(slot, "report-conflict.json"), conflictBytes = readFileSync(conflictPath), reportPath = join(slot, "report.json"), reportBytes = readFileSync(reportPath);
      try {
        writeFileSync(conflictPath, "{"); await assert.rejects(status(), /Malformed/); writeFileSync(conflictPath, conflictBytes); chmodSync(conflictPath, 0o644); await assert.rejects(status(), /unsafe|permission|private/i); chmodSync(conflictPath, 0o600);
        writeFileSync(reportPath, JSON.stringify({ ...JSON.parse(reportBytes.toString()), attempt: "wrong-attempt" })); await assert.rejects(status(), /Malformed/);
        writeFileSync(reportPath, reportBytes); chmodSync(reportPath, 0o644); await assert.rejects(status(), /unsafe|permission|private/i);
      } finally { writeFileSync(conflictPath, conflictBytes); chmodSync(conflictPath, 0o600); writeFileSync(reportPath, reportBytes); chmodSync(reportPath, 0o600); }
      await emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] }, childCtx);
      assert.equal(shutdownCalls, 0, "an aborted agent end must not request explicit shutdown");
      (globalThis as any)[countKey] = () => 1; await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, childCtx); assert.equal(shutdownCalls, 0, "active children block shutdown"); (globalThis as any)[countKey] = () => 0;
      const question = await tools.find(t => t.name === "ask_question").execute("q", { question: "Continue?" }); await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, childCtx); assert.equal(shutdownCalls, 0, "pending question blocks shutdown");
      const { sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts"); await sendNativeMessage({ sessionFile, attempt: "leaf-runtime", message: "yes", questionId: question.details.questionId, timeoutMs: 1000 });
      idle = false; await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, childCtx); await Promise.race([idleCheck, new Promise((_, reject) => setTimeout(() => reject(new Error("idle guard not checked")), 1000))]); assert.equal(shutdownCalls, 0, "non-idle session blocks shutdown");
      if (mode === "replaced-context") {
        await emit("session_before_switch", {}, childCtx); idle = true; await Promise.race([staleError, new Promise((_, reject) => setTimeout(() => reject(new Error("stale shutdown not resolved")), 1000))]);
        assert.equal(shutdownCalls, 0); assert.equal((await status()).details.participants[0].binding.shutdown, "none");
      } else {
        idle = true; await Promise.race([shutdown, new Promise((_, reject) => setTimeout(() => reject(new Error("guarded shutdown not invoked")), 3000))]);
        const deadline = Date.now() + 3000;
        while (JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).bindings[0].shutdown !== "invoked") {
          if (Date.now() >= deadline) throw new Error("shutdown invocation not durably recorded");
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      await emit("session_shutdown", { reason: "test" }); await emit("session_start", {}, childCtx);
      checkpoint = (await status()).details.participants[0].checkpoint; assert.equal(checkpoint.report, "leaf checkpoint"); assert.equal(checkpoint.reportConflict, "confirmed");
      assert.equal((await status()).details.participants[0].binding.numericExit, null);
    } finally {
      await emit("session_shutdown", { reason: "test" }); map.delete("leaf-runtime"); console.error = originalError;
      if (previousCount === undefined) delete (globalThis as any)[countKey]; else (globalThis as any)[countKey] = previousCount;
      restoreEnvVar("PI_SUBAGENT_SESSION", old.session); restoreEnvVar("PI_SUBAGENT_ID", old.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", old.grant); restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", old.auto); rmSync(dir, { recursive: true, force: true });
    }
    }
  });
  it("correction1 rejects old helper callback after same-identity receiver replacement while tree lock is held", { timeout: 6000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { startNativeReceiver, preflightNativeSubtreeStop, sendNativeSubtreeStop, readNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"), grand = join(dir, "grand"); mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 3, maxDepth: 2, maxTotalLaunches: 3 })); writeFileSync(root, ""); writeFileSync(child, ""); writeFileSync(grand, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 }), grant = await bindDelegation(res, { toolAllowlist: "read" });
    const nested = (await openDelegationTree({ cwd: dir, sessionFile: child, inherited: grant }))!, grandRes = await reserveDelegation(nested, { childSession: grand, attempt: "grand", depth: 2 }); await bindDelegation(grandRes, { toolAllowlist: "read" });
    const saved = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT }, handlers = new Map<string, Function[]>(); process.env.PI_SUBAGENT_SESSION = child; process.env.PI_SUBAGENT_ID = "runtime"; process.env.PI_SUBAGENT_TREE_GRANT = grant;
    let sends = 0, dispatches = 0; const ctx = { sessionManager: { getSessionFile: () => child }, ui: { setWidget() {} }, isIdle: () => true, shutdown() {} }, api = { on(n: string, fn: Function) { handlers.set(n, [...(handlers.get(n) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { sends++; }, events: { on() { return () => {}; }, emit() { dispatches++; } } } as any;
    const emit = async (n: string) => { for (const fn of handlers.get(n) ?? []) await fn({}, ctx); }, errors: Error[] = []; let replacement: ReturnType<typeof startNativeReceiver> | undefined, pending: Promise<any> | undefined;
    const lock = join(tree.directory, "lock"); let held = false;
    try {
      subagentDoneExtension(api); await emit("session_start"); const incarnation = preflightNativeSubtreeStop(child, "runtime").incarnation, binding = { sessionFile: child, attempt: "runtime", incarnation, id: "39d260f8-701f-40f5-ae73-9f855e706295", rootSession: root, reservationAttempt: "reservation" };
      await fenceSubtreeStop(tree, { requestId: binding.id, ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "reservation", runtimeAttempt: "runtime", incarnation }, () => true); mkdirSync(lock); held = true;
      pending = sendNativeSubtreeStop(binding, undefined, 900).then(() => null, (e: Error) => e);
      const claim = join(`${child}.native-messaging`, incarnation, "0", "claim.json"), deadline = Date.now() + 1000; while (!existsSync(claim)) { if (Date.now() > deadline) throw new Error("helper did not claim request"); await new Promise(r => setTimeout(r, 5)); }
      replacement = startNativeReceiver({ sessionFile: child, attempt: "runtime", send() {}, subtreeStop: async () => {}, onError(e) { errors.push(e); } }); fs.rmdirSync(lock); held = false;
      const error = await pending; assert.ok(error); assert.match(error.message, /uncertain|timed out/i); const state = JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")); assert.equal(state.bindings[0].controller, "unavailable"); assert.equal(state.bindings[0].checkpointId, null); assert.equal(sends, 0); assert.equal(dispatches, 0); assert.equal(readNativeSubtreeStop(binding).receipt, "unavailable");
    } finally { if (held) fs.rmdirSync(lock); replacement?.stop(); await emit("session_shutdown"); await pending?.catch(() => {}); restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); rmSync(dir, { recursive: true, force: true }); }
  });
  it("correction1 rejects ordinary native work for fenced managed receiver without grant but permits unmanaged", { timeout: 6000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop } = await import("../pi-extension/subagents/delegation-limits.ts"); const { preflightNativeSubtreeStop, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const mode of ["managed", "managed-loadout", "unsafe", "unmanaged"]) {
      const managed = mode === "managed" || mode === "managed-loadout";
      const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"); mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 2 })); writeFileSync(root, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!; if (managed) { const res = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 }); await bindDelegation(res, { toolAllowlist: "read" }); }
      if (mode === "managed-loadout") unlinkSync(`${child}.delegation-grant.json`);
      if (mode === "unsafe") symlinkSync(root, `${child}.loadout.json`);
      const saved = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT }, handlers = new Map<string, Function[]>(); process.env.PI_SUBAGENT_SESSION = child; process.env.PI_SUBAGENT_ID = "runtime"; delete process.env.PI_SUBAGENT_TREE_GRANT;
      let sends = 0; const errors: string[] = [], orig = console.error, ctx = { sessionManager: { getSessionFile: () => child }, ui: { setWidget() {} } }, emit = async (n: string, event: any = {}) => { for (const fn of handlers.get(n) ?? []) await fn(event, ctx); }, api = { on(n: string, fn: Function) { handlers.set(n, [...(handlers.get(n) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { sends++; void emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } }); } } as any;
      try { console.error = (...a: any[]) => errors.push(a.join(" ")); subagentDoneExtension(api); await emit("session_start"); if (managed) { const incarnation = preflightNativeSubtreeStop(child, "runtime").incarnation; await fenceSubtreeStop(tree, { requestId: "39d260f8-701f-40f5-ae73-9f855e706295", ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "reservation", runtimeAttempt: "runtime", incarnation }, () => true); }
        const result = await sendNativeMessage({ sessionFile: child, attempt: "runtime", message: "ordinary", timeoutMs: 700 }).then(x => x, (e: Error) => e); if (mode !== "unmanaged") { assert.equal(sends, 0, "missing or unsafe identity must not dispatch work"); assert.ok(result instanceof Error); } else { assert.equal(sends, 1); assert.equal((result as any).status, "runtime-observed"); }
      } finally { await emit("session_shutdown"); console.error = orig; restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("correction1 leaves receipt uncertain when accepted controller replacement is followed by fsync failure", { timeout: 6000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop } = await import("../pi-extension/subagents/delegation-limits.ts"); const { preflightNativeSubtreeStop, sendNativeSubtreeStop, readNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"); mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 2 })); writeFileSync(root, ""); writeFileSync(child, ""); const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, res = await reserveDelegation(tree, { childSession: child, attempt: "reservation", depth: 1 }), grant = await bindDelegation(res, { toolAllowlist: "read" });
    const saved = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT }, handlers = new Map<string, Function[]>(); process.env.PI_SUBAGENT_SESSION = child; process.env.PI_SUBAGENT_ID = "runtime"; process.env.PI_SUBAGENT_TREE_GRANT = grant;
    let sends = 0, armed = false, injected = 0; const originalRename = fs.renameSync, originalFsync = fs.fsyncSync, originalError = console.error, ctx = { sessionManager: { getSessionFile: () => child }, ui: { setWidget() {} } }, emit = async (n: string) => { for (const fn of handlers.get(n) ?? []) await fn({}, ctx); }, api = { on(n: string, fn: Function) { handlers.set(n, [...(handlers.get(n) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { sends++; } } as any;
    try { console.error = () => {}; subagentDoneExtension(api); await emit("session_start"); const incarnation = preflightNativeSubtreeStop(child, "runtime").incarnation, binding = { sessionFile: child, attempt: "runtime", incarnation, id: "39d260f8-701f-40f5-ae73-9f855e706295", rootSession: root, reservationAttempt: "reservation" }; await fenceSubtreeStop(tree, { requestId: binding.id, ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "reservation", runtimeAttempt: "runtime", incarnation }, () => true);
      fs.renameSync = ((from: any, to: any) => { const r = originalRename(from, to); if (String(to) === join(tree.directory, "state.json") && JSON.parse(readFileSync(to, "utf8")).bindings[0].controller === "accepted") armed = true; return r; }) as typeof fs.renameSync;
      fs.fsyncSync = ((fd: number) => { if (armed && fstatSync(fd).isDirectory()) { armed = false; injected++; throw Object.assign(new Error("injected post-replacement failure"), { code: "EIO" }); } return originalFsync(fd); }) as typeof fs.fsyncSync; syncBuiltinESMExports();
      const failure = await sendNativeSubtreeStop(binding, undefined, 700).then(() => null, (e: Error) => e); assert.equal(injected, 1); assert.equal(JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).bindings[0].controller, "accepted"); assert.ok(failure); assert.match(failure.message, /timed out|uncertain/i); assert.equal(readNativeSubtreeStop(binding).receipt, "unavailable"); assert.equal(sends, 0);
      fs.renameSync = originalRename; fs.fsyncSync = originalFsync; syncBuiltinESMExports(); const parent = createMockExtensionApi(); subagentsModule.default(parent.api); delete process.env.PI_SUBAGENT_TREE_GRANT;
      const status = await parent.registeredTools.find(t => t.name === "subagent_stop").execute("status", { action: "subtree-stop-status", requestId: binding.id }, undefined, undefined, { sessionManager: { getSessionFile: () => root, getSessionId: () => "root-id" } });
      assert.equal(status.details.participants[0].binding.controller, "accepted"); assert.equal(status.details.participants[0].evidence.receipt, "unavailable"); process.env.PI_SUBAGENT_TREE_GRANT = grant; await emit("session_start"); assert.equal(readNativeSubtreeStop(binding).receipt, "unavailable"); assert.equal(injected, 1); assert.equal(sends, 0);
    } finally { fs.renameSync = originalRename; fs.fsyncSync = originalFsync; syncBuiltinESMExports(); await emit("session_shutdown"); console.error = originalError; restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); rmSync(dir, { recursive: true, force: true }); }
  });
  it("refuses leaf checkpoint and shutdown when its inherited grant is missing or malformed", { timeout: 6000 }, async () => {
    const { openDelegationTree, reserveDelegation, bindDelegation, fenceSubtreeStop, subtreeStopSnapshot } = await import("../pi-extension/subagents/delegation-limits.ts");
    const { preflightNativeSubtreeStop, sendNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    for (const mode of ["missing", "malformed"]) {
      const dir = realpathSync(createTestDir()), root = join(dir, "root"), child = join(dir, "child"); mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 2, maxDepth: 1, maxTotalLaunches: 2 })); writeFileSync(root, ""); writeFileSync(child, "");
      const tree = (await openDelegationTree({ cwd: dir, sessionFile: root }))!, reservation = await reserveDelegation(tree, { childSession: child, attempt: "leaf-res", depth: 1 }), grant = await bindDelegation(reservation, { toolAllowlist: "read" });
      const saved = { session: process.env.PI_SUBAGENT_SESSION, id: process.env.PI_SUBAGENT_ID, grant: process.env.PI_SUBAGENT_TREE_GRANT, auto: process.env.PI_SUBAGENT_AUTO_EXIT }; process.env.PI_SUBAGENT_SESSION = child; process.env.PI_SUBAGENT_ID = "leaf-runtime"; process.env.PI_SUBAGENT_TREE_GRANT = grant; process.env.PI_SUBAGENT_AUTO_EXIT = "0";
      const handlers = new Map<string, Function[]>(), errors: string[] = [], originalError = console.error; let guidance = 0, shutdown = 0;
      const ctx = { sessionManager: { getSessionFile: () => child }, ui: { setWidget() {} }, isIdle: () => true, shutdown() { shutdown++; } }, api = { on(n: string, fn: Function) { handlers.set(n, [...(handlers.get(n) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { guidance++; } } as any;
      const emit = async (n: string, event: any = {}) => { for (const fn of handlers.get(n) ?? []) await fn(event, ctx); };
      try {
        console.error = (...args: any[]) => errors.push(args.join(" ")); subagentDoneExtension(api); await emit("session_start"); const incarnation = preflightNativeSubtreeStop(child, "leaf-runtime").incarnation, id = "39d260f8-701f-40f5-ae73-9f855e706295";
        await fenceSubtreeStop(tree, { requestId: id, ownerSession: root, ownerAttempt: null, targetSession: child, reservationAttempt: "leaf-res", runtimeAttempt: "leaf-runtime", incarnation }, () => true);
        if (mode === "missing") delete process.env.PI_SUBAGENT_TREE_GRANT; else process.env.PI_SUBAGENT_TREE_GRANT = "invalid-grant";
        await assert.rejects(sendNativeSubtreeStop({ sessionFile: child, attempt: "leaf-runtime", incarnation, id, rootSession: root, reservationAttempt: "leaf-res" }, undefined, 1000), /receiver refused; fence retained/i);
        const snapshot = await subtreeStopSnapshot(tree, id); assert.deepEqual(snapshot.activeAttempts, ["leaf-res"]); assert.equal(snapshot.bindings[0].controller, "unavailable"); assert.equal(snapshot.bindings[0].checkpointId, null); assert.equal(snapshot.bindings[0].shutdown, "none"); assert.equal(snapshot.bindings[0].numericExit, null); assert.equal(guidance, 0); assert.equal(shutdown, 0);
      } finally { await emit("session_shutdown", { reason: "test" }); console.error = originalError; restoreEnvVar("PI_SUBAGENT_SESSION", saved.session); restoreEnvVar("PI_SUBAGENT_ID", saved.id); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", saved.grant); restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved.auto); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("runs composed public checkpoint/status with a production watcher confirming target exit", async () => {
    const { openDelegationTree, reserveDelegation, finishDelegation, reserveResume } = await import("../pi-extension/subagents/delegation-limits.ts");
    const dir = realpathSync(createTestDir()), parentFile = join(dir, "parent"), sessionFile = join(dir, "child");
    mkdirSync(join(dir, ".pi")); writeFileSync(join(dir, ".pi/subagent-limits.json"), JSON.stringify({ version: 1, maxActive: 3, maxDepth: 1, maxTotalLaunches: 6 }));
    writeFileSync(parentFile, ""); writeFileSync(sessionFile, "");
    const tree = (await openDelegationTree({ cwd: dir, sessionFile: parentFile }))!;
    const reservation = await reserveDelegation(tree, { childSession: sessionFile, attempt: "reservation", depth: 1 });
    const savedSession = process.env.PI_SUBAGENT_SESSION, savedId = process.env.PI_SUBAGENT_ID, savedGrant = process.env.PI_SUBAGENT_TREE_GRANT;
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "runtime-attempt"; delete process.env.PI_SUBAGENT_TREE_GRANT;
    const handlers = new Map<string, Function[]>();
    const emit = async (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) await fn(...args); };
    let dispatched = "", notify!: () => void;
    const sent = new Promise<void>(resolve => { notify = resolve; });
    const childCtx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} } };
    const childApi = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { dispatched = text; notify(); } } as any;
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi(), watcher = new AbortController();
    try {
      subagentDoneExtension(childApi); await emit("session_start", {}, childCtx);
      subagentsModule.default(parent.api);
      const running: any = { id: "runtime-attempt", parentSessionId: "parent-id", name: "worker", task: "fixture", surface: "fake", startTime: Date.now(), onePhase: true, sessionFile, delegationReservation: reservation, abortController: watcher };
      map.set(running.id, running);
      let confirmExit!: () => void; const exited = new Promise<void>(resolve => { confirmExit = resolve; });
      let removed = 0;
      const watched = watchSubagent(running, watcher.signal, { getExitProbe: () => () => 0, getModuleAbortSignal: () => watcher.signal, pollForExit: async () => { await exited; return { exitCode: 0, completionEvidence: "exit-probe" }; }, observeRunningSubagent() {}, deliverPendingQuestion() {}, readScreen: () => "", copyClaudeSession: () => ({ state: "missing" }), closeSurface() {}, isCurrent: () => map.get(running.id) === running, remove: (id: string) => { assert.equal(map.get(id), running); map.delete(id); removed++; }, release() {} });
      const tool = parent.registeredTools.find((t: any) => t.name === "subagent_stop"), ctx = { sessionManager: { getSessionId: () => "parent-id", getSessionFile: () => parentFile } };
      const call = (args: any) => tool.execute("id", args, undefined, undefined, ctx);
      await assert.rejects(call({ name: "worker", action: "checkpoint-drain" }), /scope.*tree/i);
      const cancelled = new AbortController(); cancelled.abort();
      await assert.rejects(tool.execute("id", { name: "worker", action: "checkpoint-drain", scope: "tree" }, cancelled.signal, undefined, ctx), /cancelled before mutation/i);
      running.cli = "claude"; await assert.rejects(call({ name: "worker", action: "checkpoint-drain", scope: "tree" }), /managed native/i); delete running.cli;
      running.trackingState = "retained-uncertain"; await assert.rejects(call({ name: "worker", action: "checkpoint-drain", scope: "tree" }), /unknown|reconcile/i); delete running.trackingState;
      assert.equal(JSON.parse(readFileSync(join(tree.directory, "state.json"), "utf8")).version, 1);
      const pending = call({ name: "worker", action: "checkpoint-drain", scope: "tree" });
      await sent;
      await assert.rejects(reserveDelegation(tree, { childSession: join(dir, "new"), attempt: "new", depth: 1 }), /fenced/);
      const id = /^\[native-checkpoint (.+?)\]/.exec(dispatched)![1];
      const incarnation = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, "current.json"), "utf8")).incarnation;
      const reportText = `[checkpoint-report ${id} ${incarnation}]\nwork remains`;
      for (const message of [{ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: reportText }] }, { role: "assistant", stopReason: "error", content: [{ type: "text", text: reportText }] }, { role: "assistant", stopReason: "length", content: [{ type: "text", text: reportText }] }, { role: "toolResult", content: [{ type: "text", text: reportText }] }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${id} wrong]\nstale` }] }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reportText }, { type: "text", text: "ambiguous" }] }]) await emit("message_end", { message });
      assert.equal((await call({ action: "checkpoint-status", requestId: id })).details.report, null);
      const originalLink = fs.linkSync;
      try {
        fs.linkSync = ((from: any, to: any) => { if (String(to).endsWith("/report.json")) throw new Error("injected private report write failure"); return originalLink(from, to); }) as typeof fs.linkSync; syncBuiltinESMExports();
        await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reportText }] } });
      } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); }
      assert.equal((await call({ action: "checkpoint-status", requestId: id })).details.report, null);
      await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reportText }] } });
      const early = await call({ action: "checkpoint-status", requestId: id });
      assert.equal(early.details.report, "work remains"); assert.equal(early.details.receipt, "unavailable");
      await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reportText }] } });
      assert.equal((await call({ action: "checkpoint-status", requestId: id })).details.reportConflict, "unknown");
      await emit("message_end", { message: { role: "user", content: [{ type: "text", text: dispatched }] } });
      await emit("message_end", { message: { role: "user", content: [{ type: "text", text: dispatched }] } });
      const result = await pending;
      assert.equal(result.details.receipt, "runtime-observed");
      let status = await call({ action: "checkpoint-status", requestId: id });
      assert.equal(status.details.report, "work remains"); assert.equal(status.details.drained, false); assert.equal(status.details.numericExit, "unavailable");
      try {
        fs.linkSync = ((from: any, to: any) => { if (String(to).endsWith("/report-conflict.json")) throw new Error("injected conflict write failure"); return originalLink(from, to); }) as typeof fs.linkSync; syncBuiltinESMExports();
        await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${id} ${incarnation}]\nconflicting assertion` }] } });
      } finally { fs.linkSync = originalLink; syncBuiltinESMExports(); }
      const uncertainConflict = await call({ action: "checkpoint-status", requestId: id });
      assert.equal(uncertainConflict.details.report, "work remains"); assert.equal(uncertainConflict.details.reportConflict, "unknown");
      await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `[checkpoint-report ${id} ${incarnation}]\nconflicting assertion` }] } });
      const conflictStatus = await call({ action: "checkpoint-status", requestId: id });
      assert.equal(conflictStatus.details.report, "work remains"); assert.equal(conflictStatus.details.reportConflict, "confirmed"); assert.match(conflictStatus.content[0].text, /report conflict=confirmed/);
      await emit("session_shutdown", {}, childCtx); await emit("session_start", {}, childCtx);
      assert.equal((await call({ action: "checkpoint-status", requestId: id })).details.reportConflict, "confirmed");
      const store = join(`${sessionFile}.native-messaging`, incarnation);
      const slot = readdirSync(store).map(n => join(store, n)).find(p => existsSync(join(p, "envelope.json")) && JSON.parse(readFileSync(join(p, "envelope.json"), "utf8")).id === id)!;
      const receiptPath = join(slot, "receipt.json"), claimPath = join(slot, "claim.json"), reportPath = join(slot, "report.json"), conflictPath = join(slot, "report-conflict.json"), receiptBytes = readFileSync(receiptPath), claimBytes = readFileSync(claimPath), reportBytes = readFileSync(reportPath), conflictBytes = readFileSync(conflictPath);
      const receipt = JSON.parse(receiptBytes.toString()), report = JSON.parse(reportBytes.toString());
      try {
        for (const damaged of [{ ...receipt, version: 3 }, { ...receipt, reservationAttempt: "stale" }, { ...receipt, incarnation: "stale" }, { ...receipt, status: "success" }, { ...receipt, unexpected: true }]) {
          writeFileSync(receiptPath, JSON.stringify(damaged));
          await assert.rejects(call({ action: "checkpoint-status", requestId: id }), /Malformed checkpoint receipt/);
        }
        writeFileSync(receiptPath, receiptBytes);
        for (const damaged of [{ ...report, version: 3 }, { ...report, id: "f79d85e1-5046-47ab-993e-984f9c828804" }, { ...report, attempt: "stale" }, { ...report, rootSession: sessionFile }, { ...report, text: "" }, { ...report, unexpected: true }]) {
          writeFileSync(reportPath, JSON.stringify(damaged));
          await assert.rejects(call({ action: "checkpoint-status", requestId: id }), /Malformed checkpoint report/);
        }
        writeFileSync(reportPath, "{"); await assert.rejects(call({ action: "checkpoint-status", requestId: id }), /Malformed/);
        writeFileSync(reportPath, reportBytes); unlinkSync(claimPath);
        await assert.rejects(call({ action: "checkpoint-status", requestId: id }));
        writeFileSync(claimPath, claimBytes, { mode: 0o600 }); chmodSync(receiptPath, 0o644);
        await assert.rejects(call({ action: "checkpoint-status", requestId: id }), /unsafe|permission|private/i);
        chmodSync(receiptPath, 0o600); chmodSync(reportPath, 0o644);
        await assert.rejects(call({ action: "checkpoint-status", requestId: id }), /unsafe|permission|private/i);
        chmodSync(reportPath, 0o600); chmodSync(conflictPath, 0o644);
        await assert.rejects(call({ action: "checkpoint-status", requestId: id }), /unsafe|permission|private/i);
        chmodSync(conflictPath, 0o600); writeFileSync(conflictPath, "{");
        await assert.rejects(call({ action: "checkpoint-status", requestId: id }), /Malformed/);
      } finally { writeFileSync(receiptPath, receiptBytes); chmodSync(receiptPath, 0o600); writeFileSync(reportPath, reportBytes); chmodSync(reportPath, 0o600); writeFileSync(conflictPath, conflictBytes); chmodSync(conflictPath, 0o600); if (!existsSync(claimPath)) writeFileSync(claimPath, claimBytes, { mode: 0o600 }); }
      const restored = await call({ action: "checkpoint-status", requestId: id });
      assert.equal(restored.details.receipt, "runtime-observed"); assert.equal(restored.details.reportConflict, "confirmed");
      confirmExit(); const resultFromWatcher = await watched;
      assert.equal(resultFromWatcher.reportedExitCode, 0); assert.equal(removed, 1); assert.equal(map.has(running.id), false);
      status = await call({ action: "checkpoint-status", requestId: id });
      assert.equal(status.details.drained, true); assert.equal(status.details.activeManagedAttempts, 0);
      await assert.rejects(reserveResume(tree, sessionFile, "resume"), /fenced/);
    } finally { map.delete("runtime-attempt"); await emit("session_shutdown", {}, childCtx); restoreEnvVar("PI_SUBAGENT_SESSION", savedSession); restoreEnvVar("PI_SUBAGENT_ID", savedId); restoreEnvVar("PI_SUBAGENT_TREE_GRANT", savedGrant); rmSync(dir, { recursive: true, force: true }); }
  });
  it("delivers subtree control through the native receiver once with a durable receipt", async () => {
    const { startNativeReceiver, preflightNativeSubtreeStop, sendNativeSubtreeStop, readNativeSubtreeStop } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    let calls = 0;
    const receiver = startNativeReceiver({ sessionFile, attempt: "run", send() { throw new Error("unexpected guidance"); }, async subtreeStop() { calls++; }, onError(e) { throw e; }, intervalMs: 10000 });
    try {
      const { incarnation } = preflightNativeSubtreeStop(sessionFile, "run");
      const binding = { sessionFile, attempt: "run", incarnation, id: "00000000-0000-4000-8000-000000000003", rootSession: join(dir, "root.jsonl"), reservationAttempt: "reservation" };
      const sent = sendNativeSubtreeStop(binding, undefined, 1000);
      await receiver.scan();
      assert.equal((await sent).receipt, "runtime-observed");
      await receiver.scan();
      assert.equal(calls, 1);
      assert.equal(readNativeSubtreeStop(binding).receipt, "runtime-observed");
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("registers managed subtree stop request and status as explicit actions", () => {
    const parent = createMockExtensionApi();
    subagentsModule.default(parent.api);
    const tool = parent.registeredTools.find((t: any) => t.name === "subagent_stop");
    const actions = tool.parameters.properties.action.anyOf?.map((v: any) => v.const) ?? tool.parameters.properties.action.enum;
    assert.ok(actions.includes("subtree-stop-request"), "subtree-stop-request must be registered");
    assert.ok(actions.includes("subtree-stop-status"), "subtree-stop-status must be registered");
  });
  it("registers explicit tree checkpoint drain without weakening abort", async () => {
    const parent = createMockExtensionApi();
    subagentsModule.default(parent.api);
    const tool = parent.registeredTools.find((t: any) => t.name === "subagent_stop");
    const actions = tool.parameters.properties.action.anyOf?.map((v: any) => v.const) ?? tool.parameters.properties.action.enum;
    assert.ok(actions.includes("checkpoint-drain"), "checkpoint-drain must be a registered action");
    assert.ok(actions.includes("abort-request"));
    await assert.rejects(tool.execute("id", { name: "child", action: "checkpoint-drain" }, undefined, undefined, { sessionManager: { getSessionId: () => "parent" } }), /scope.*tree/i);
  });
  it("does not advertise abort for snapshot contexts while preserving guidance", async () => {
    const { sendNativeAbortRequest, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), savedSession = process.env.PI_SUBAGENT_SESSION, savedId = process.env.PI_SUBAGENT_ID;
    Object.assign(process.env, { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_ID: "snapshot" });
    const handlers = new Map<string, Function[]>();
    const emit = async (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) await fn(...args); };
    const controller = new AbortController(); let dispatched = "", signalDispatched!: () => void;
    const observed = new Promise<void>(resolve => { signalDispatched = resolve; });
    const ctx = { signal: controller.signal, sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} }, isIdle: () => false, abort() { throw new Error("must not abort"); } };
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { dispatched = text; signalDispatched(); } } as any;
    try {
      subagentDoneExtension(child); await emit("session_start", {}, ctx); await emit("agent_start", {}, ctx);
      await assert.rejects(sendNativeAbortRequest({ sessionFile, attempt: "snapshot" }), /does not support/i);
      const manifest = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, "current.json"), "utf8"));
      assert.equal(existsSync(join(`${sessionFile}.native-messaging`, manifest.incarnation, "0")), false);
      const pending = sendNativeMessage({ sessionFile, attempt: "snapshot", message: "guidance", timeoutMs: 1000 });
      await observed; await emit("message_end", { message: { role: "user", content: [{ type: "text", text: dispatched }] } });
      assert.equal((await pending).status, "runtime-observed");
      const throwingCtx = { ...ctx, get signal() { throw new Error("private getter detail"); } };
      await emit("agent_start", {}, throwingCtx);
      const observedAgain = new Promise<void>(resolve => { signalDispatched = resolve; });
      const another = sendNativeMessage({ sessionFile, attempt: "snapshot", message: "still available", timeoutMs: 1000 });
      await observedAgain; await emit("message_end", { message: { role: "user", content: [{ type: "text", text: dispatched }] } });
      assert.equal((await another).status, "runtime-observed");
    } finally { await emit("session_shutdown", {}, ctx); restoreEnvVar("PI_SUBAGENT_SESSION", savedSession); restoreEnvVar("PI_SUBAGENT_ID", savedId); rmSync(dir, { recursive: true, force: true }); }
  });
  it("routes public abort to the active child context without resolving a question", async () => {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const savedSession = process.env.PI_SUBAGENT_SESSION, savedId = process.env.PI_SUBAGENT_ID;
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "abort-attempt";
    const handlers = new Map<string, Function[]>(), tools: any[] = [];
    const emit = async (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) await fn(...args); };
    let invocations = 0, idle = false, currentFile = sessionFile, failAbort = false;
    const cooperative = new AbortController(), watcher = new AbortController();
    let currentRun = cooperative;
    const ctx = { sessionManager: { getSessionFile: () => currentFile }, ui: { setWidget() {} }, isIdle: () => idle, get signal() { return currentRun.signal; }, abort() { invocations++; if (failAbort) throw new Error("sensitive SDK error"); currentRun.abort(); } };
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool(t: any) { tools.push(t); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { throw new Error("unexpected guidance"); } } as any;
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>, parent = createMockExtensionApi();
    try {
      subagentDoneExtension(child); await emit("session_start", {}, ctx); await emit("agent_start", {}, ctx);
      subagentsModule.default(parent.api);
      map.set("abort-attempt", { id: "abort-attempt", parentSessionId: "parent", name: "native-test", sessionFile, cli: "pi", abortController: watcher });
      const question = await tools.find(t => t.name === "ask_question").execute("q", { question: "Which?" });
      const tool = parent.registeredTools.find((t: any) => t.name === "subagent_stop");
      const invoke = (args: any, parentId = "parent") => tool.execute("id", args, undefined, undefined, { sessionManager: { getSessionId: () => parentId } });
      // Core run B starts while A's queued agent_end and B's agent_start are
      // deliberately withheld. The published turn is still A's, not B's.
      const runB = new AbortController(); currentRun = runB;
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /idle|stale/i);
      assert.equal(invocations, 0); assert.equal(runB.signal.aborted, false);
      // Publish an A request, then process an old delayed start while B is
      // current. Its new nonce binds B and cannot authorize the A request.
      currentRun = cooperative;
      const { sendNativeAbortRequest } = await import("../pi-extension/subagents/native-messaging.ts");
      const oldRequest = sendNativeAbortRequest({ sessionFile, attempt: "abort-attempt", timeoutMs: 1000 });
      currentRun = runB; await emit("agent_start", {}, ctx);
      await assert.rejects(oldRequest, /idle|stale/i);
      assert.equal(invocations, 0); assert.equal(runB.signal.aborted, false);
      const newRequest = await invoke({ name: "native-test", action: "abort-request" });
      assert.equal(newRequest.details.status, "abort-invoked"); assert.equal(runB.signal.aborted, true);
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /idle|stale/i);
      await emit("agent_end", { messages: [] }, ctx); // delayed old end is fail-closed
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /idle|stale/i);
      invocations = 0; currentRun = cooperative; await emit("agent_start", {}, ctx);
      await assert.rejects(invoke({ name: "native-test" }), /explicit/i);
      await assert.rejects(invoke({ name: "native-test", action: "kill" }), /explicit/i);
      await assert.rejects(invoke({ name: "missing", action: "abort-request" }), /currently tracked/i);
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }, "other-parent"), /currently tracked/i);
      const manifestPath = join(`${sessionFile}.native-messaging`, "current.json");
      const savedManifest = readFileSync(manifestPath, "utf8"), oldManifest = JSON.parse(savedManifest); oldManifest.capabilities = ["correlated-questions-v2"];
      writeFileSync(manifestPath, JSON.stringify(oldManifest));
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /support/i);
      writeFileSync(manifestPath, savedManifest);
      idle = true; await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /idle|stale/i); idle = false;
      currentFile = join(dir, "other.jsonl"); await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /idle|stale/i); currentFile = sessionFile;
      const cooperativeTool = new Promise<string>(resolve => cooperative.signal.addEventListener("abort", () => resolve("aborted"), { once: true }));
      const result = await invoke({ name: "native-test", action: "abort-request" });
      assert.equal(result.details.status, "abort-invoked"); assert.equal(invocations, 1); assert.equal(await cooperativeTool, "aborted");
      assert.equal(map.has("abort-attempt"), true, "abort must not clear running child"); assert.equal(watcher.signal.aborted, false);
      const manifest = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, "current.json"), "utf8"));
      const q = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, manifest.incarnation, `question-${question.details.questionId}.json`), "utf8"));
      assert.equal(q.state, "pending");
      currentRun = new AbortController(); await emit("agent_start", {}, ctx);
      failAbort = true;
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), (e: Error) => /SDK dispatch failed/i.test(e.message) && !/sensitive/.test(e.message));
      assert.equal(invocations, 2); failAbort = false;
      await emit("session_before_switch", {}, ctx);
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /idle|stale/i);
      await emit("agent_start", {}, ctx); await emit("agent_end", { messages: [] }, ctx);
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /idle|stale/i);
      map.set("abort-attempt", { id: "abort-attempt", parentSessionId: "parent", name: "native-test", sessionFile, cli: "other" });
      await assert.rejects(invoke({ name: "native-test", action: "abort-request" }), /native Pi/);
      assert.equal(invocations, 2);
    } finally {
      await emit("session_shutdown", {}); map.delete("abort-attempt"); restoreEnvVar("PI_SUBAGENT_SESSION", savedSession); restoreEnvVar("PI_SUBAGENT_ID", savedId); rmSync(dir, { recursive: true, force: true });
    }
  });
  it("notifies an agentless child's registered question without accepting mismatched identities", async () => {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const keys = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT"] as const, saved = keys.map(k => process.env[k]);
    Object.assign(process.env, { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_ID: "agentless-attempt", PI_SUBAGENT_NAME: "agentless-child" }); delete process.env.PI_SUBAGENT_AGENT;
    const handlers = new Map<string, Function[]>(), tools: any[] = [], notifications: any[] = [];
    const emit = async (event: string, ...args: any[]) => { for (const fn of handlers.get(event) ?? []) await fn(...args); };
    const ctx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} } };
    const child = { on(event: string, fn: Function) { handlers.set(event, [...handlers.get(event) ?? [], fn]); }, registerTool(t: any) { tools.push(t); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() {} } as any;
    const parent = createMockExtensionApi(); parent.api.sendMessage = (m: any) => notifications.push(m);
    const running = { id: "agentless-attempt", name: "agentless-child", agent: undefined, sessionFile, startTime: Date.now() };
    try {
      subagentDoneExtension(child); await emit("session_start", {}, ctx); subagentsModule.default(parent.api);
      const ask = await tools.find(t => t.name === "ask_question").execute("q", { question: "Which?" });
      (subagentsModule.__test__ as any).deliverPendingQuestion({ ...running, agent: "wrong" });
      assert.equal(notifications.length, 0); assert.equal(existsSync(`${sessionFile}.ask`), true);
      (subagentsModule.__test__ as any).deliverPendingQuestion(running);
      (subagentsModule.__test__ as any).deliverPendingQuestion(running);
      assert.equal(notifications.length, 1); assert.equal(notifications[0].details.questionId, ask.details.questionId);
      assert.match(notifications[0].content, /questionId:/);
    } finally { await emit("session_shutdown", {}, ctx); keys.forEach((k, i) => restoreEnvVar(k, saved[i])); rmSync(dir, { recursive: true, force: true }); }
  });
  it("retains stripped correlated signals and supports genuine legacy signals", async () => {
    const { startNativeReceiver, publishQuestionNotification } = await import("../pi-extension/subagents/native-messaging.ts");
    const parent = createMockExtensionApi(), notifications: any[] = []; parent.api.sendMessage = (m: any) => notifications.push(m); subagentsModule.default(parent.api);
    for (const variant of ["version", "all-markers", "legacy"] as const) {
      const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), id = `signal-${variant}`;
      const running = { id, name: "child", agent: "worker", sessionFile, startTime: Date.now() };
      const receiver = variant === "legacy" ? undefined : startNativeReceiver({ sessionFile, attempt: id, send() {}, onError() {}, intervalMs: 10000 });
      try {
        let question: any;
        if (receiver) {
          question = receiver.askQuestion({ name: "child", agent: "worker", question: "Which?" }); publishQuestionNotification(question);
          const signal = JSON.parse(readFileSync(`${sessionFile}.ask`, "utf8")); delete signal.version;
          writeFileSync(`${sessionFile}.ask`, JSON.stringify(variant === "version" ? signal : { name: "child", agent: "worker", question: "Which?" }));
        } else writeFileSync(`${sessionFile}.ask`, JSON.stringify({ name: "child", agent: "worker", question: "Which?" }));
        (subagentsModule.__test__ as any).deliverPendingQuestion(running);
        if (receiver) {
          assert.equal(notifications.length, 0, variant); assert.equal(existsSync(`${sessionFile}.ask`), true);
          assert.equal(JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, question.incarnation, `question-${question.questionId}.json`), "utf8")).state, "pending");
        } else { assert.equal(notifications.length, 1); assert.equal(notifications[0].details.legacy, true); assert.equal(existsSync(`${sessionFile}.ask`), false); }
      } finally { receiver?.stop(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("fails closed on incomplete or mismatched receiver metadata and malformed legacy shapes", async () => {
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    const parent = createMockExtensionApi(), notifications: any[] = []; parent.api.sendMessage = (m: any) => notifications.push(m); subagentsModule.default(parent.api);
    for (const variant of ["missing-manifest", "corrupt-manifest", "wrong-attempt", "bad-capabilities", "partial-shape"] as const) {
      const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), id = `invalid-${variant}`;
      const running = { id, name: "child", agent: "worker", sessionFile, startTime: Date.now() };
      const receiver = variant === "partial-shape" ? undefined : startNativeReceiver({ sessionFile, attempt: id, send() {}, onError() {}, intervalMs: 10000 });
      try {
        const askFile = `${sessionFile}.ask`, manifestFile = join(`${sessionFile}.native-messaging`, "current.json");
        writeFileSync(askFile, JSON.stringify(variant === "partial-shape" ? { question: "Which?" } : { name: "child", agent: "worker", question: "Which?" }));
        if (variant === "missing-manifest") unlinkSync(manifestFile);
        if (variant === "corrupt-manifest") writeFileSync(manifestFile, "{");
        if (variant === "wrong-attempt" || variant === "bad-capabilities") {
          const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
          if (variant === "wrong-attempt") manifest.attempt = "different"; else manifest.capabilities = "invalid";
          writeFileSync(manifestFile, JSON.stringify(manifest));
        }
        (subagentsModule.__test__ as any).deliverPendingQuestion(running);
        assert.equal(notifications.length, 0, variant); assert.equal(existsSync(askFile), true, variant);
      } finally { receiver?.stop(); rmSync(dir, { recursive: true, force: true }); }
    }
  });
  it("notifies the parent and only an observed correlated reply wakes the child", async () => {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const keys = ["PI_SUBAGENT_SESSION", "PI_SUBAGENT_ID", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_AUTO_EXIT"] as const;
    const saved = keys.map(k => process.env[k]);
    Object.assign(process.env, { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_ID: "correlation-attempt", PI_SUBAGENT_NAME: "corr-child", PI_SUBAGENT_AGENT: "worker", PI_SUBAGENT_AUTO_EXIT: "1" });
    const handlers = new Map<string, Function[]>(), tools: any[] = [], notifications: any[] = []; let shutdown = 0, sent = 0;
    const emit = async (event: string, ...args: any[]) => { for (const fn of handlers.get(event) ?? []) await fn(...args); };
    const ctx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} }, shutdown() { shutdown++; } };
    const child = { on(event: string, fn: Function) { handlers.set(event, [...handlers.get(event) ?? [], fn]); }, registerTool(t: any) { tools.push(t); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { sent++; void emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } }); } } as any;
    const parent = createMockExtensionApi(); parent.api.sendMessage = (m: any) => notifications.push(m);
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const running = { id: "correlation-attempt", name: "corr-child", agent: "worker", sessionFile, startTime: Date.now() };
    try {
      subagentDoneExtension(child); await emit("session_start", {}, ctx); subagentsModule.default(parent.api); map.set(running.id, running);
      const ask = await tools.find(t => t.name === "ask_question").execute("q", { question: "Which?" });
      (subagentsModule.__test__ as any).deliverPendingQuestion(running);
      (subagentsModule.__test__ as any).deliverPendingQuestion(running);
      assert.equal(notifications.length, 1); assert.equal(notifications[0].details.questionId, ask.details.questionId);
      assert.match(notifications[0].content, /questionId:/);
      await emit("input", { source: "interactive", text: "not an answer" }, ctx); await emit("agent_start", {}, ctx);
      await emit("agent_end", { messages: [] }, ctx); assert.equal(shutdown, 0);
      const tool = parent.registeredTools.find(t => t.name === "subagent_message");
      const refused = await tool.execute("x", { name: running.name, message: "no" }, undefined, undefined, {});
      assert.equal(refused.isError, true); assert.equal(refused.details.questionId, ask.details.questionId); assert.equal(sent, 0);
      await assert.rejects(tool.execute("x", { name: running.name, message: "wrong", delivery: "native", questionId: "00000000-0000-4000-8000-000000000000" }, undefined, undefined, {}), /question/i);
      const result = await tool.execute("x", { name: running.name, message: "yes", questionId: ask.details.questionId }, undefined, undefined, {});
      assert.equal(result.details.status, "runtime-observed"); assert.equal(sent, 1);
      map.delete(running.id); // Parent and child are separate processes in production.
      await emit("agent_end", { messages: [] }, ctx); assert.equal(shutdown, 1);
    } finally { await emit("session_shutdown", {}, ctx); map.delete(running.id); keys.forEach((k, i) => restoreEnvVar(k, saved[i])); rmSync(dir, { recursive: true, force: true }); }
  });
  it("keeps a question pending across delayed native input propagation", async () => {
    const { sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const saved = [process.env.PI_SUBAGENT_SESSION, process.env.PI_SUBAGENT_ID, process.env.PI_SUBAGENT_AUTO_EXIT];
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "a"; process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    const handlers = new Map<string, Function[]>(), tools: any[] = []; let shutdown = 0;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { release = r; }), reached = new Promise<void>(r => { entered = r; });
    const emit = async (name: string, event: any, ctx: any) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
    const ctx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} }, shutdown() { shutdown++; } };
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool(tool: any) { tools.push(tool); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { void emit("input", { source: "extension", text }, ctx); } } as any;
    child.on("input", async () => { entered(); await gate; });
    let abort = new AbortController(); let pending: Promise<void> | undefined;
    try {
      subagentDoneExtension(child); await emit("session_start", {}, ctx);
      pending = assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "guidance", signal: abort.signal, timeoutMs: 1000 }), /uncertain/);
      await Promise.race([reached, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("native input not reached")), 500))]);
      await tools.find(t => t.name === "ask_question").execute("q", { question: "Which?" });
      release(); await new Promise<void>(r => setImmediate(r));
      await emit("agent_start", {}, ctx);
      await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      assert.equal(shutdown, 0, "native guidance must not resolve the pending question");
      await emit("input", { source: "interactive", text: "answer" }, ctx);
      await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      assert.equal(shutdown, 0, "interactive guidance must not resolve a correlated question");
    } finally {
      release(); abort.abort(); await pending; await emit("session_shutdown", {}, ctx);
      restoreEnvVar("PI_SUBAGENT_SESSION", saved[0]); restoreEnvVar("PI_SUBAGENT_ID", saved[1]); restoreEnvVar("PI_SUBAGENT_AUTO_EXIT", saved[2]); rmSync(dir, { recursive: true, force: true });
    }
  });
  it("keeps question-pending refusal receipts without reporting an SDK failure", async () => {
    const { startNativeReceiver, sendNativeMessage, NativeQuestionPendingError } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-native-diagnostics-"))), sessionFile = join(dir, "child.jsonl");
    const errors: Error[] = []; let sends = 0, verified = false;
    const receiver = startNativeReceiver({ sessionFile, attempt: "diagnostic-attempt", send() { sends++; throw new NativeQuestionPendingError("Use a correlated reply"); }, onError(error) { errors.push(error); } });
    try {
      // Publish guidance first, then ask before the receiver scans: exercise
      // the receiver refusal receipt, not the new sender preflight refusal.
      const sending = sendNativeMessage({ sessionFile, attempt: "diagnostic-attempt", message: "unrelated guidance", timeoutMs: 1000 });
      const question = receiver.askQuestion({ name: "child", agent: "worker", question: "Which marker?" });
      await assert.rejects(sending, /question pending/i);
      const store = join(`${sessionFile}.native-messaging`, question.incarnation);
      const receipt = JSON.parse(readFileSync(join(store, "0", "receipt.json"), "utf8"));
      assert.equal(receipt.status, "failed"); assert.equal(receipt.reason, "question-pending");
      assert.equal(sends, 1);
      assert.equal(JSON.parse(readFileSync(join(store, `question-${question.questionId}.json`), "utf8")).state, "pending");
      assert.equal(errors.length, 0, "expected question refusal must not be reported as an SDK failure");
      verified = true;
    } finally { receiver.stop(); if (verified) rmSync(dir, { recursive: true, force: true }); }
  });
  it("routes native diagnostics through the UI without changing the editor draft", async () => {
    for (const hasUI of [true, false]) {
      const handlers = new Map<string, Function[]>(), notifications: any[] = [], errors: string[] = [];
      let draft = "unfinished user input"; const originalError = console.error;
      const ctx = { hasUI, sessionManager: { getSessionFile() {} }, ui: { setWidget() {}, notify(message: string, type: string) { notifications.push({ message, type }); }, getEditorText() { return draft; }, setEditorText(text: string) { draft = text; } }, get signal(): AbortSignal { throw new Error("secret prompt credential"); } };
      const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; } } as any;
      const emit = async (name: string) => { for (const fn of handlers.get(name) ?? []) await fn({}, ctx); };
      console.error = (...args: any[]) => { errors.push(args.join(" ")); };
      try {
        subagentDoneExtension(child); await emit("session_start"); await emit("agent_start");
        assert.equal(notifications.length, hasUI ? 1 : 0, "native diagnostics must use the declared UI mode");
        assert.equal(errors.length, hasUI ? 0 : 1, "only headless diagnostics may use stderr");
        if (hasUI) assert.equal(notifications[0].type, "error");
        const message = hasUI ? notifications[0].message : errors[0];
        assert.match(message, /Native abort signal unavailable/); assert.match(message, /inspect retained records/);
        assert.doesNotMatch(message, /secret|prompt|credential/);
        assert.equal(draft, "unfinished user input");
      } finally { await emit("session_shutdown"); console.error = originalError; }
    }
  });
  it("still reports unexpected native SDK dispatch failures", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-native-sdk-error-"))), sessionFile = join(dir, "child.jsonl");
    const cause = new Error("private SDK exception"), errors: Error[] = []; let verified = false;
    const receiver = startNativeReceiver({ sessionFile, attempt: "sdk-attempt", send() { throw cause; }, onError(error) { errors.push(error); } });
    try {
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "sdk-attempt", message: "guidance", timeoutMs: 1000 }), /SDK dispatch failed/);
      assert.equal(errors.length, 1); assert.equal(errors[0].message, "Native SDK invocation failed"); assert.equal(errors[0].cause, cause);
      const manifest = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, "current.json"), "utf8"));
      const receipt = JSON.parse(readFileSync(join(`${sessionFile}.native-messaging`, manifest.incarnation, "0", "receipt.json"), "utf8"));
      assert.equal(receipt.status, "failed"); assert.equal(receipt.reason, "sdk-error");
      verified = true;
    } finally { receiver.stop(); if (verified) rmSync(dir, { recursive: true, force: true }); }
  });
  it("reports safe nested native validation causes", async () => {
    const { sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const saved = [process.env.PI_SUBAGENT_SESSION, process.env.PI_SUBAGENT_ID]; process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "a";
    const handlers = new Map<string, Function[]>(), errors: string[] = []; const old = console.error;
    let reported!: () => void; const errorSeen = new Promise<void>(r => { reported = r; });
    const ctx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} } };
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { throw new Error("secret prompt credential"); } } as any;
    const emit = async (name: string, event: any) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
    console.error = (...args: any[]) => { errors.push(args.join(" ")); reported(); };
    try {
      subagentDoneExtension(child); await emit("session_start", {});
      const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const store = join(root, manifest.incarnation);
      mkdirSync(join(store, "0"), { mode: 0o700 }); writeFileSync(join(store, "0", "envelope.json"), "{", { mode: 0o600 });
      await Promise.race([errorSeen, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("native error not reported")), 1000))]);
      assert.match(errors.join("\n"), /Malformed native messaging JSON record/);
      assert.match(errors.join("\n"), /inspect/i);
    } finally { await emit("session_shutdown", {}); console.error = old; restoreEnvVar("PI_SUBAGENT_SESSION", saved[0]); restoreEnvVar("PI_SUBAGENT_ID", saved[1]); rmSync(dir, { recursive: true, force: true }); }
  });
  it("redacts SDK exception text from child diagnostics", async () => {
    const { sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"), saved = [process.env.PI_SUBAGENT_SESSION, process.env.PI_SUBAGENT_ID];
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "a";
    const handlers = new Map<string, Function[]>(), errors: string[] = []; const old = console.error;
    const ctx = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} } };
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage() { throw new Error("secret prompt credential"); } } as any;
    const emit = async (name: string, event: any) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
    console.error = (...args: any[]) => { errors.push(args.join(" ")); };
    try {
      subagentDoneExtension(child); await emit("session_start", {});
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "sensitive input", timeoutMs: 1000 }), /SDK dispatch failed/);
      assert.match(errors.join("\n"), /Native SDK invocation failed/);
      assert.doesNotMatch(errors.join("\n"), /secret|credential|sensitive input/);
    } finally { await emit("session_shutdown", {}); console.error = old; restoreEnvVar("PI_SUBAGENT_SESSION", saved[0]); restoreEnvVar("PI_SUBAGENT_ID", saved[1]); rmSync(dir, { recursive: true, force: true }); }
  });
  it("routes the registered parent tool through the registered child lifecycle", async () => {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const savedSession = process.env.PI_SUBAGENT_SESSION, savedId = process.env.PI_SUBAGENT_ID;
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "attempt1";
    const handlers = new Map<string, Function[]>();
    const emit = async (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) await fn(...args); };
    let sends = 0; const childTools: any[] = [];
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool(tool: any) { childTools.push(tool); }, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string, options: any) { sends++; assert.equal(options.deliverAs, "steer"); assert.match(text, /first\nsecond/); void emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } }); } } as any;
    const context = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} } };
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const parent = createMockExtensionApi();
    try {
      subagentDoneExtension(child); await emit("session_start", {}, context);
      subagentsModule.default(parent.api);
      map.set("attempt1", { id: "attempt1", name: "native-test", sessionFile, cli: "pi" });
      const tool = parent.registeredTools.find((t: any) => t.name === "subagent_message");
      const result = await tool.execute("id", { name: " native-test ", message: "first\nsecond" }, undefined, undefined, {});
      assert.equal(result.details.status, "runtime-observed"); assert.equal(sends, 1);
      const question = await childTools.find((t) => t.name === "ask_question").execute("q", { question: "Which?" });
      const refused = await tool.execute("id", { name: "native-test", message: "guidance" }, undefined, undefined, {});
      assert.equal(refused.isError, true); assert.equal(refused.details.questionId, question.details.questionId);
      assert.equal(sends, 1, "native guidance must not resolve a pending question");
      map.delete("attempt1");
      await assert.rejects(tool.execute("id", { name: "native-test", message: "x", delivery: "native" }, undefined, undefined, {}), /currently running/);
      map.set("attempt1", { id: "attempt1", name: "native-test", sessionFile, cli: "claude" });
      await assert.rejects(tool.execute("id", { name: "native-test", message: "x", delivery: "native" }, undefined, undefined, {}), /currently running/);
      assert.equal(sends, 1);
    } finally {
      await emit("session_shutdown", {}); map.delete("attempt1");
      restoreEnvVar("PI_SUBAGENT_SESSION", savedSession); restoreEnvVar("PI_SUBAGENT_ID", savedId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("rejects placeholder native messages before publication or SDK dispatch", async () => {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const savedSession = process.env.PI_SUBAGENT_SESSION, savedId = process.env.PI_SUBAGENT_ID;
    process.env.PI_SUBAGENT_SESSION = sessionFile; process.env.PI_SUBAGENT_ID = "placeholder-attempt";
    const handlers = new Map<string, Function[]>();
    const emit = async (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) await fn(...args); };
    let sends = 0;
    const child = { on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); }, registerTool() {}, registerShortcut() {}, getAllTools() { return []; }, sendUserMessage(text: string) { sends++; void emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } }); } } as any;
    const context = { sessionManager: { getSessionFile: () => sessionFile }, ui: { setWidget() {} } };
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const parent = createMockExtensionApi();
    try {
      subagentDoneExtension(child); await emit("session_start", {}, context); subagentsModule.default(parent.api);
      map.set("placeholder-attempt", { id: "placeholder-attempt", name: "placeholder-child", sessionFile });
      const tool = parent.registeredTools.find((t: any) => t.name === "subagent_message");
      const root = `${sessionFile}.native-messaging`;
      const incarnation = JSON.parse(readFileSync(join(root, "current.json"), "utf8")).incarnation;
      const store = join(root, incarnation), before = readdirSync(store).sort();
      for (const delivery of [undefined, "native"] as const) for (const message of ["...", "  …  ", "·•~-", "  "]) {
        const result = await tool.execute("id", { name: "placeholder-child", message, delivery }, undefined, undefined, {});
        assert.equal(sends, 0, `${JSON.stringify(message)} must not reach the SDK`);
        assert.match(result.details.error, /message.*(required|placeholder)/i);
        assert.notEqual(result.details.status, "runtime-observed");
        assert.deepEqual(readdirSync(store).sort(), before, "no envelope, intent or receipt should be allocated");
      }
      const result = await tool.execute("id", { name: "placeholder-child", message: "... please continue" }, undefined, undefined, {});
      assert.equal(result.details.status, "runtime-observed"); assert.equal(sends, 1);
    } finally {
      await emit("session_shutdown", {}); map.delete("placeholder-attempt");
      restoreEnvVar("PI_SUBAGENT_SESSION", savedSession); restoreEnvVar("PI_SUBAGENT_ID", savedId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("fails closed before mux access for invalid names, delivery and receiver", async () => {
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const parent = createMockExtensionApi(); subagentsModule.default(parent.api);
    const tool = parent.registeredTools.find((t: any) => t.name === "subagent_message");
    try {
      map.set("missing", { id: "missing", name: "route-test", sessionFile });
      assert.match((await tool.execute("id", { name: "  ", message: "x" }, undefined, undefined, {})).details.error, /name/i);
      await assert.rejects(tool.execute("id", { name: "route-test", message: "x" }, undefined, undefined, {}), /failed|uncertain/i);
      await assert.rejects(tool.execute("id", { name: "route-test", message: "x", delivery: "bogus" }, undefined, undefined, {}), /delivery/i);
      map.set("duplicate", { id: "duplicate", name: "route-test", sessionFile });
      const result = await tool.execute("id", { name: "route-test", message: "x" }, undefined, undefined, {});
      assert.match(result.details.error, /ambiguous/i);
    } finally { map.delete("missing"); map.delete("duplicate"); rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not fall back on unsafe receiver or cancellation after publication", async () => {
    const { startNativeReceiver } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const parent = createMockExtensionApi(); subagentsModule.default(parent.api);
    const tool = parent.registeredTools.find((t: any) => t.name === "subagent_message");
    const receiver = startNativeReceiver({ sessionFile, attempt: "route-abort", send() {}, onError() {}, intervalMs: 10000 });
    try {
      map.set("route-abort", { id: "route-abort", name: "route-abort", sessionFile });
      chmodSync(`${sessionFile}.native-messaging`, 0o755);
      await assert.rejects(tool.execute("id", { name: "route-abort", message: "x" }, undefined, undefined, {}), /unsafe.*no terminal fallback/i);
      chmodSync(`${sessionFile}.native-messaging`, 0o700);
      const abort = new AbortController();
      const pending = tool.execute("id", { name: "route-abort", message: "x" }, abort.signal, undefined, {});
      abort.abort();
      await assert.rejects(pending, /cancelled after publication.*uncertain.*no terminal fallback/i);
      await assert.rejects(tool.execute("id", { name: "route-abort", message: "timeout" }, undefined, undefined, {}), /timed out.*uncertain.*no terminal fallback/i);
    } finally { receiver.stop(); map.delete("route-abort"); rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects Pi terminal delivery while external CLI and finished requests keep their mux path", async () => {
    const savedRex = process.env.REX_BLOCK, savedTmux = process.env.TMUX;
    delete process.env.REX_BLOCK; delete process.env.TMUX;
    const map = (subagentsModule.__test__ as any).runningSubagents as Map<string, any>;
    const parent = createMockExtensionApi(); subagentsModule.default(parent.api);
    const tool = parent.registeredTools.find((t: any) => t.name === "subagent_message");
    try {
      map.set("route-legacy", { id: "route-legacy", name: "route-legacy", sessionFile: "/unused" });
      await assert.rejects(tool.execute("id", { name: "route-legacy", message: "x", delivery: "terminal" }, undefined, undefined, {}), /native delivery.*no terminal input/i);
      map.set("route-legacy", { id: "route-legacy", name: "route-legacy", sessionFile: "/unused", cli: "claude" });
      assert.equal((await tool.execute("id", { name: "route-legacy", message: "x" }, undefined, undefined, {})).details.error, "mux not available");
      map.delete("route-legacy");
      assert.equal((await tool.execute("id", { name: "route-legacy", message: "x" }, undefined, undefined, {})).details.error, "mux not available");
    } finally { map.delete("route-legacy"); restoreEnvVar("REX_BLOCK", savedRex); restoreEnvVar("TMUX", savedTmux); }
  });
  it("retains old incarnation work without redispatch after restart and abort", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let calls = 0;
    const first = startNativeReceiver({ sessionFile, attempt: "a", send() { calls++; }, onError() {}, intervalMs: 10000 });
    let second: ReturnType<typeof startNativeReceiver> | undefined;
    try {
      const abort = new AbortController();
      const pending = sendNativeMessage({ sessionFile, attempt: "a", message: "one", signal: abort.signal, timeoutMs: 500 });
      await first.scan(); assert.equal(calls, 1); first.stop();
      second = startNativeReceiver({ sessionFile, attempt: "a", send() { calls++; }, onError() {}, intervalMs: 10000 });
      await second.scan(); assert.equal(calls, 1); abort.abort();
      await assert.rejects(pending, /uncertain/);
    } finally { first.stop(); second?.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects unsafe store permissions and malformed manifests", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, onError() {}, intervalMs: 10000 });
    const root = `${sessionFile}.native-messaging`;
    try {
      chmodSync(root, 0o755); await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "one" }), /Unsafe/);
      chmodSync(root, 0o700); writeFileSync(join(root, "current.json"), "not json");
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "one" }), /JSON/);
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
});


describe("native messaging failure boundaries", () => {
  it("refuses symlinks and explicit capacity exhaustion", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl");
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send() {}, onError() {}, intervalMs: 10000 });
    const root = `${sessionFile}.native-messaging`;
    try {
      const manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const store = join(root, manifest.incarnation);
      for (let i = 0; i < 128; i++) mkdirSync(join(store, String(i)), { mode: 0o700 });
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "x" }), /capacity/i);
      rmSync(join(root, "current.json")); symlinkSync(join(dir, "elsewhere"), join(root, "current.json"));
      await assert.rejects(sendNativeMessage({ sessionFile, attempt: "a", message: "x" }));
      assert.throws(() => startNativeReceiver({ sessionFile, attempt: "a", send() {}, onError() {} }));
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("leaves a claimed message uncertain on receipt persistence failure or shutdown", async () => {
    const { startNativeReceiver, sendNativeMessage } = await import("../pi-extension/subagents/native-messaging.ts");
    const dir = realpathSync(createTestDir()), sessionFile = join(dir, "child.jsonl"); let text = "";
    const receiver = startNativeReceiver({ sessionFile, attempt: "a", send(value: string) { text = value; }, onError() {}, intervalMs: 10000 });
    try {
      const pending = sendNativeMessage({ sessionFile, attempt: "a", message: "x", timeoutMs: 60 });
      await receiver.scan();
      const root = `${sessionFile}.native-messaging`, manifest = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
      const slot = join(root, manifest.incarnation, "0");
      writeFileSync(join(slot, "receipt.json"), "invalid", { mode: 0o600 });
      await assert.rejects(receiver.observe({ role: "user", content: [{ type: "text", text }] }));
      await assert.rejects(pending, /receipt error.*uncertain/);
      receiver.stop();
      await receiver.observe({ role: "user", content: [{ type: "text", text }] });
      assert.equal(readFileSync(join(slot, "receipt.json"), "utf8"), "invalid");
      assert.ok(existsSync(join(slot, "claim.json")));
    } finally { receiver.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
});
