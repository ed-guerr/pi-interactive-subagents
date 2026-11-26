/**
 * Integration test harness for pi-interactive-subagents.
 *
 * Provides utilities to:
 * - Detect whether tmux is available
 * - Create isolated test environments with test agent definitions
 * - Start real pi sessions in tmux panes
 * - Poll for file creation and screen output
 * - Clean up panes and temp files after tests
 */
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
  isMuxAvailable,
  createSurface,
  createSurfaceSplit,
  sendCommand,
  sendLongCommand,
  readScreen,
  readScreenAsync,
  closeSurface,
  shellEscape,
} from "../../pi-extension/subagents/mux.ts";

// Re-export surface primitives for tests (dispatched by mux.ts)
export {
  createSurface,
  createSurfaceSplit,
  sendCommand,
  sendLongCommand,
  readScreen,
  readScreenAsync,
  closeSurface,
  shellEscape,
};

const execFileAsync = promisify(execFile);

// ── Paths ──

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HARNESS_DIR, "../..");
const TEST_AGENTS_SRC = join(HARNESS_DIR, "agents");

/**
 * Absolute path to the extension source in the working tree.
 *
 * Integration tests must exercise the code on the current branch — NOT the
 * version installed as a pi-package under `~/.pi/agent/git/...` or the project
 * mirror under `.pi/git/...`, which stays pinned to the last released tag.
 *
 * We force-load this file via `pi -ne -e <path>` in startPi() below so local
 * edits are always the code under test, regardless of what pi-packages are
 * installed on the host.
 */
const EXTENSION_SOURCE = join(PROJECT_ROOT, "pi-extension", "subagents", "index.ts");

// ── Configuration ──

/** Model used for integration tests. Override with PI_TEST_MODEL env var. */
export const TEST_MODEL = process.env.PI_TEST_MODEL ?? "anthropic/claude-haiku-4-5";

/** Per-test timeout in ms. Override with PI_TEST_TIMEOUT env var. */
export const PI_TIMEOUT = Number(process.env.PI_TEST_TIMEOUT ?? "120000");

// ── Backend detection ──

/**
 * Which mux backends the integration tests can run against — the ones the
 * test process itself is running in (tmux when $TMUX is set, Rex when
 * $REX_BLOCK is set; both when nested).
 */
export function getAvailableBackends(): string[] {
  const backends: string[] = [];
  if (process.env.TMUX) backends.push("tmux");
  if (process.env.REX_BLOCK) backends.push("rex");
  return backends;
}

/** True for Rex block ids (e.g. block:01a2...) vs tmux pane ids (%12). */
function isRexSurface(surface: string): boolean {
  return surface.startsWith("block:");
}

export function focusSurface(surface: string): void {
  if (isRexSurface(surface)) return; // rex: focus is irrelevant to the CLI; no-op
  execFileSync("tmux", ["select-pane", "-t", surface], { encoding: "utf8" });
}

export function getFocusedSurface(backend?: string): string | null {
  try {
    if (backend === "rex" || (backend === undefined && process.env.REX_BLOCK && !process.env.TMUX)) {
      const block = process.env.REX_BLOCK!;
      const view = JSON.parse(
        execFileSync("rex", ["-s", block, "api", "call", "session.view", "{}"], {
          encoding: "utf8",
        }),
      ) as { active_window_id?: string; windows?: { window_id: string; focused_block_id?: string }[] };
      const win = view.windows?.find((w) => w.window_id === view.active_window_id);
      return win?.focused_block_id ?? null;
    }
    const panes = execFileSync("tmux", ["list-panes", "-F", "#{pane_id} #{pane_active}"], {
      encoding: "utf8",
    });
    const activeLine = panes.split("\n").find((line) => line.endsWith(" 1"));
    return activeLine?.split(" ")[0] ?? null;
  } catch {
    return null;
  }
}

export async function waitForFocusedSurface(
  surface: string,
  timeout: number = PI_TIMEOUT,
): Promise<void> {
  const backend = isRexSurface(surface) ? "rex" : "tmux";
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (getFocusedSurface(backend) === surface) return;
    await sleep(200);
  }

  throw new Error(
    `Timeout (${timeout}ms) waiting for focused ${backend} surface ${surface}; ` +
      `current focus is ${getFocusedSurface(backend) ?? "unknown"}`,
  );
}

// ── Test environment ──

export interface TestEnv {
  /** Temp directory serving as the test project root */
  dir: string;
  /** Panes created during the test (cleaned up automatically) */
  surfaces: string[];
  /** Temp files to clean up */
  tempFiles: string[];
}

/**
 * Create an isolated test environment with test agent definitions.
 * The temp dir has `.pi/agents/` containing copies of all test agents.
 */
export function createTestEnv(): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "pi-integ-"));
  const agentsDir = join(dir, ".pi", "agents");
  mkdirSync(agentsDir, { recursive: true });

  // Copy test agent definitions into the project-local agents dir, pinning
  // their model to the test model. The definitions' default is an Anthropic
  // model, which hangs in setups without an Anthropic login (local model
  // dev boxes); the subagent inherits the frontmatter model (index.ts:
  // effectiveModel = params.model ?? agentDefs.model), so we rewrite it.
  if (existsSync(TEST_AGENTS_SRC)) {
    for (const file of readdirSync(TEST_AGENTS_SRC)) {
      if (file.endsWith(".md")) {
        let content = readFileSync(join(TEST_AGENTS_SRC, file), "utf8");
        content = content.replace(/^model:.*$/m, `model: ${TEST_MODEL}`);
        writeFileSync(join(agentsDir, file), content);
      }
    }
  }

  return { dir, surfaces: [], tempFiles: [] };
}

/**
 * Clean up all resources created during the test.
 */
export function cleanupTestEnv(env: TestEnv): void {
  for (const surface of env.surfaces) {
    try {
      closeSurface(surface);
    } catch {}
  }
  for (const file of env.tempFiles) {
    try {
      unlinkSync(file);
    } catch {}
  }
  try {
    rmSync(env.dir, { recursive: true, force: true });
  } catch {}
}

/**
 * Create a surface and register it for automatic cleanup.
 */
export function createTrackedSurface(env: TestEnv, name: string): string {
  const surface = createSurface(name);
  env.surfaces.push(surface);
  return surface;
}

export function createTrackedSurfaceSplit(
  env: TestEnv,
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  const surface = createSurfaceSplit(name, direction, fromSurface);
  env.surfaces.push(surface);
  return surface;
}

/**
 * Remove a surface from tracking (after manual close).
 */
export function untrackSurface(env: TestEnv, surface: string): void {
  env.surfaces = env.surfaces.filter((s) => s !== surface);
}

// ── Pi session management ──

/**
 * Start a pi session in a mux surface with the subagents extension loaded.
 * Returns immediately — the pi process runs asynchronously in the surface.
 *
 * The command ends with a sentinel so we can detect when pi exits:
 *   `pi ...; echo '__TEST_DONE_'$?'__'`
 */
export function startPi(
  surface: string,
  testDir: string,
  task: string,
  opts?: { model?: string; extraArgs?: string; extraEnv?: Record<string, string> },
): void {
  const model = opts?.model ?? TEST_MODEL;
  const extra = opts?.extraArgs ?? "";
  // Env vars for the pi process (the pane's shell has its own env, so the
  // prefix must be part of the launch command).
  const extraEnvPrefix = Object.entries(opts?.extraEnv ?? {})
    .map(([k, v]) => `${k}=${shellEscape(v)}`)
    .join(" ");

  // Force pi to load the working-tree extension (not an installed pi-package
  // snapshot). `-ne` disables extension auto-discovery, `-e <path>` loads the
  // current branch's source directly. Without this, the tests silently run
  // against whatever version is checked out under `~/.pi/agent/git/...`.
  const cmd = [
    `cd ${shellEscape(testDir)} &&`,
    extraEnvPrefix,
    `pi`,
    `-ne`,
    `-e ${shellEscape(EXTENSION_SOURCE)}`,
    `--model ${shellEscape(model)}`,
    extra,
    shellEscape(task),
  ]
    .filter(Boolean)
    .join(" ");

  sendLongCommand(surface, `${cmd}; echo '__TEST_DONE_'$?'__'`, {
    scriptPath: join(testDir, `test-launch-${Date.now()}.sh`),
  });
}

// ── Polling helpers ──

/**
 * Poll until a regex pattern appears in the surface's screen output.
 * Throws on timeout with the last screen contents for debugging.
 */
export async function waitForScreen(
  surface: string,
  pattern: RegExp,
  timeout: number = PI_TIMEOUT,
  lines: number = 200,
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const screen = await readScreenAsync(surface, lines);
      if (pattern.test(screen)) return screen;
    } catch {}
    await sleep(2000);
  }

  let finalScreen = "";
  try {
    finalScreen = readScreen(surface, lines);
  } catch {}
  throw new Error(
    `Timeout (${timeout}ms) waiting for pattern ${pattern}.\nLast screen:\n${finalScreen.slice(-1000)}`,
  );
}

/**
 * Poll until a file exists and optionally matches a content pattern.
 * Returns the file content on success.
 */
export async function waitForFile(
  path: string,
  timeout: number = PI_TIMEOUT,
  contentPattern?: RegExp,
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8");
      if (!contentPattern || contentPattern.test(content)) return content;
    }
    await sleep(2000);
  }
  throw new Error(
    `Timeout (${timeout}ms) waiting for file: ${path}` +
      (contentPattern ? ` matching ${contentPattern}` : ""),
  );
}

/**
 * Wait for the pi process in a surface to exit (sentinel detection).
 * Returns the exit code.
 */
export async function waitForPiExit(
  surface: string,
  timeout: number = PI_TIMEOUT,
): Promise<number> {
  const screen = await waitForScreen(surface, /__TEST_DONE_(\d+)__/, timeout);
  const match = screen.match(/__TEST_DONE_(\d+)__/);
  return match ? parseInt(match[1], 10) : -1;
}

// ── Utilities ──

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function uniqueId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/**
 * Register a temp file for cleanup.
 */
export function trackTempFile(env: TestEnv, path: string): void {
  env.tempFiles.push(path);
}

// ── Mux-surface test helpers (per-backend) ──

/**
 * Get the current session/window/pane and pane size for a backend.
 */
export function getMuxInfo(backend: string): {
  backend: string;
  session: string;
  window: string;
  pane: string;
  width: number;
  height: number;
} {
  if (backend === "rex") {
    const block = process.env.REX_BLOCK!;
    const inspect = JSON.parse(
      execFileSync("rex", ["-s", block, "block", "inspect", block, "--json"], {
        encoding: "utf8",
      }),
    ) as { session_id: string };
    const view = JSON.parse(
      execFileSync("rex", ["-s", block, "api", "call", "session.view", "{}"], {
        encoding: "utf8",
      }),
    ) as { active_window_id?: string };
    const size = JSON.parse(
      execFileSync("rex", ["-s", block, "block", "call", "-b", block, "size", "{}"], {
        encoding: "utf8",
      }),
    ) as { columns: number; rows: number };
    return {
      backend,
      session: inspect.session_id,
      window: view.active_window_id ?? "",
      pane: block,
      width: size.columns,
      height: size.rows,
    };
  }

  // tmux
  const output = execFileSync(
    "tmux",
    [
      "display-message",
      "-p",
      "#{session_name} #{window_index} #{pane_id} #{pane_width} #{pane_height}",
    ],
    { encoding: "utf8" },
  ).trim();

  const [session, window, pane, width, height] = output.split(" ");
  return { backend, session, window, pane, width: parseInt(width, 10), height: parseInt(height, 10) };
}

/**
 * Ensure the current mux session is focused so pane sizes reflect the active
 * view. tmux: pane sizes only report meaningful values for the active
 * window, so attach first. rex: no-op — the CLI talks to the server
 * directly and block sizes are reported regardless of focus.
 */
export function ensureMuxFocused(backend: string): void {
  if (backend !== "tmux") return;
  const { session, window } = getMuxInfo(backend);
  try {
    execFileSync("tmux", ["attach-session", "-t", `${session}:${window}`], {
      stdio: "ignore",
    });
  } catch {
    // If attach fails (no terminal available), continue with current state
  }
}

/**
 * Wait for the mux to be ready.
 */
export async function waitForMuxReady(backend: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    try {
      if (backend === "rex") {
        execFileSync("rex", ["whoami", "--json"], { stdio: "ignore" });
      } else {
        execFileSync("tmux", ["list-sessions"], { stdio: "ignore" });
      }
      return true;
    } catch {
      await sleep(500);
    }
  }
  return false;
}

/**
 * Run a command in a surface and capture the screen.
 * tmux: send-keys + capture-pane. rex: send + capture --unwrap (no
 * soft-wrapping in the captured text, so sentinel matching works in narrow
 * panes).
 */
export async function runTestCommand(
  backend: string,
  surface: string,
  command: string,
  waitMs: number = 2000,
): Promise<string> {
  if (backend === "rex") {
    await execFileAsync("rex", ["-s", surface, "send", "-b", surface, "--", command]);
    await execFileAsync("rex", ["-s", surface, "send-key", "-b", surface, "enter"]);
    await sleep(waitMs);
    const capture = await execFileAsync("rex", [
      "-s", surface, "capture", "-b", surface, "--trim", "--unwrap",
    ]);
    return capture.stdout;
  }

  const escapedCommand = command.replace(/'/g, "'\\''");
  await execFileAsync("tmux", ["send-keys", "-t", surface, "-l", escapedCommand]);
  await execFileAsync("tmux", ["send-keys", "-t", surface, "Enter"]);
  await sleep(waitMs);
  const capture = await execFileAsync("tmux", ["capture-pane", "-t", surface, "-p"]);
  return capture.stdout;
}
