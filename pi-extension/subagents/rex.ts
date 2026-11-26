/**
 * Rex surface layer — the Rex terminal multiplexer backend.
 *
 * Mirrors the exported contract of tmux.ts so mux.ts can dispatch between
 * backends. Everything the extension does to a Rex pane goes through this
 * file: create/split a block, type a command into it, read its screen, and
 * close it. (pollForExit is shared in mux.ts; it only needs this file's
 * readScreenAsync for the slow path.)
 *
 * Surfaces are Rex block ids (e.g. `block:01a2...`). Splits always target
 * the parent pi's block (`$REX_BLOCK`) so they follow the agent rather than
 * the user's focus.
 *
 * Session scoping: unlike tmux pane ids, Rex block targets only resolve
 * within the caller's default session, so every call passes `-s <block>` —
 * a full block id names the session that holds it. This keeps surfaces
 * working if the user drags a subagent pane into another session.
 *
 * CLI shape verified against rex 0.1.0-preview.25; see rex-update.md.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Per-call CLI timeout. Rex's default is 10s; capture streams in chunks,
 * so long scrollbacks still fit. */
const REX_TIMEOUT_MS = 10_000;

// ── Availability ──

const commandAvailability = new Map<string, boolean>();

function hasCommand(command: string): boolean {
  if (commandAvailability.has(command)) {
    return commandAvailability.get(command)!;
  }

  let available = false;
  try {
    execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
    available = true;
  } catch {
    available = false;
  }

  commandAvailability.set(command, available);
  return available;
}

let rexVerified: boolean | null = null;

/**
 * True when running inside a Rex terminal with the rex binary on PATH.
 * `REX_BLOCK` is set by Rex in every terminal it opens (analog of $TMUX);
 * a one-shot `rex whoami` confirms the server is actually reachable and the
 * caller is in a Rex block (guards against a leaked/stale REX_BLOCK, e.g.
 * pi running inside tmux inside a Rex pane — there whoami reports no block
 * and the tmux backend wins instead).
 */
export function isRexAvailable(): boolean {
  if (!process.env.REX_BLOCK || !hasCommand("rex")) return false;
  if (rexVerified === null) {
    try {
      execFileSync("rex", ["whoami", "--json"], {
        stdio: "ignore",
        timeout: REX_TIMEOUT_MS,
      });
      rexVerified = true;
    } catch {
      rexVerified = false;
    }
  }
  return rexVerified;
}

function requireRex(): void {
  if (!isRexAvailable()) {
    throw new Error(
      "rex is required for the Rex backend. Start pi inside a Rex terminal " +
        "(or set PI_SUBAGENT_MUX=tmux to use tmux instead).",
    );
  }
}

// ── Parent block resolution ──

let parentBlockCache: string | null = null;

function blockAlive(block: string): boolean {
  try {
    execFileSync(
      "rex",
      ["-s", block, "block", "inspect", block, "--json"],
      { stdio: "ignore", timeout: REX_TIMEOUT_MS },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * The parent pi's block — the anchor new subagent blocks split from.
 * Prefers $REX_BLOCK (fixed at pi start, stable across window moves);
 * falls back to `rex whoami` if the env value no longer resolves, e.g.
 * after the parent pane was recreated.
 */
export function parentBlock(): string {
  if (parentBlockCache) return parentBlockCache;

  const fromEnv = process.env.REX_BLOCK;
  if (fromEnv && blockAlive(fromEnv)) {
    parentBlockCache = fromEnv;
    return fromEnv;
  }

  try {
    const out = execFileSync("rex", ["whoami", "--json"], {
      encoding: "utf8",
      timeout: REX_TIMEOUT_MS,
    });
    const id: unknown = (JSON.parse(out) as { block_id?: unknown }).block_id;
    if (typeof id === "string" && id.startsWith("block:")) {
      parentBlockCache = id;
      return id;
    }
  } catch {
    // fall through to the error below
  }

  throw new Error(
    "rex: cannot resolve the parent block ($REX_BLOCK is stale and whoami reports no block)",
  );
}

/** Test hook: clear the cached parent block. */
export function __resetParentBlockCache__(): void {
  parentBlockCache = null;
}

// ── Pane layout ──

const SPLIT_DIRECTIONS: Record<"left" | "right" | "up" | "down", string> = {
  left: "left",
  right: "right",
  up: "above",
  down: "below",
};

let rebalanceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Re-balance subagent blocks so repeated splits don't leave them lopsided.
 * Rex halves the anchor's space on every split (like tmux), so without this
 * panes drift to uneven widths. Phase 3: equalizes the parent window's
 * split tree via session.view + session.resize_pane, debounced. Phase 1:
 * no-op (cosmetic only — must never break spawning or watching).
 */
function rebalanceSurfaces(): void {
  void rebalanceTimer; // phase 3 hook — see rex-update.md
}

// ── Surface primitives ──

function parseBlockId(output: string): string {
  const parsed = JSON.parse(output) as { block_ids?: string[] };
  const block = parsed.block_ids?.[0];
  if (!block || !block.startsWith("block:")) {
    throw new Error(`Unexpected rex split output: ${output.slice(0, 200)}`);
  }
  return block;
}

/**
 * Create a new block for a subagent: a right split off the parent pi's
 * block, so new panes follow the agent rather than the user's focus.
 * The pane runs a shell; the launch command is typed in afterwards
 * (two-phase spawn — the command embeds the surface id).
 *
 * Returns the new block id.
 */
export function createSurface(name: string): string {
  return createSurfaceSplit(name, "right");
}

/**
 * Create a new split in the given direction from an optional source block.
 * The block is labeled with the subagent name so the Rex app shows it
 * (tmux panes can't be named).
 *
 * Returns the new block id.
 */
export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  requireRex();

  const anchor = fromSurface ?? parentBlock();
  const args = [
    "-s",
    anchor,
    "split",
    "-b",
    anchor,
    `--split=${SPLIT_DIRECTIONS[direction]}`,
    // Never steal the user's focus (parity with tmux split-window -d).
    "--focus=false",
  ];
  if (name) {
    args.push("--label", name.slice(0, 128));
  }
  args.push("--json");

  const out = execFileSync("rex", args, {
    encoding: "utf8",
    timeout: REX_TIMEOUT_MS,
  });

  const block = parseBlockId(out);
  rebalanceSurfaces();
  return block;
}

/**
 * Create a block whose own program is the launch script (Phase 3
 * one-phase spawn). The script is the pane's program, so there is no shell
 * to wait for and the pane's exit status becomes the script's exit status.
 * `--keep-open` preserves the pane after exit so the sentinel and the
 * process state stay readable; the extension closes the pane afterwards.
 *
 * Returns the new block id.
 */
export function spawnSurfaceFromScript(name: string, scriptPath: string): string {
  requireRex();

  const anchor = parentBlock();
  const args = [
    "-s",
    anchor,
    "split",
    "-b",
    anchor,
    "--split=right",
    "--focus=false",
    "--keep-open",
  ];
  if (name) {
    args.push("--label", name.slice(0, 128));
  }
  args.push("--json", "--", "bash", scriptPath);

  const out = execFileSync("rex", args, {
    encoding: "utf8",
    timeout: REX_TIMEOUT_MS,
  });

  const block = parseBlockId(out);
  rebalanceSurfaces();
  return block;
}

/**
 * Send a command string to a block and execute it. Text is injected exactly
 * as provided (no tmux send-keys wrap corruption); `--` guards commands
 * that start with a dash.
 */
export function sendCommand(surface: string, command: string): void {
  requireRex();
  execFileSync(
    "rex",
    ["-s", surface, "send", "-b", surface, "--", command],
    { encoding: "utf8", timeout: REX_TIMEOUT_MS },
  );
  execFileSync(
    "rex",
    ["-s", surface, "send-key", "-b", surface, "enter"],
    { encoding: "utf8", timeout: REX_TIMEOUT_MS },
  );
}

function captureSurface(surface: string): string {
  // --unwrap joins soft-wrapped lines so the sentinel can't be split across
  // a line break in a narrow pane; --trim drops trailing blank lines.
  // rex capture has no line-count flag — callers slice the tail.
  return execFileSync(
    "rex",
    ["-s", surface, "capture", "-b", surface, "--trim", "--unwrap"],
    { encoding: "utf8", timeout: REX_TIMEOUT_MS },
  );
}

function tailLines(text: string, lines: number): string {
  const n = Math.max(1, lines);
  const all = text.split("\n");
  return all.length > n ? all.slice(-n).join("\n") : text;
}

/**
 * Read the screen contents of a block (sync): the last `lines` lines of
 * screen + scrollback.
 */
export function readScreen(surface: string, lines = 50): string {
  requireRex();
  return tailLines(captureSurface(surface), lines);
}

/**
 * Read the screen contents of a block (async).
 */
export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
  requireRex();
  const { stdout } = await execFileAsync(
    "rex",
    ["-s", surface, "capture", "-b", surface, "--trim", "--unwrap"],
    { encoding: "utf8", timeout: REX_TIMEOUT_MS },
  );
  return tailLines(stdout, lines);
}

/**
 * Close a block. Best-effort: the pane may already be gone (user closed it,
 * or the window was destroyed), which must not break the exit path.
 */
export function closeSurface(surface: string): void {
  requireRex();
  try {
    execFileSync("rex", ["-s", surface, "block", "close", surface], {
      encoding: "utf8",
      timeout: REX_TIMEOUT_MS,
    });
  } catch {
    // Surface already gone — closing is idempotent by intent.
  }
  rebalanceSurfaces();
}

// ── Exit probing (Phase 3) ──

/**
 * The pane program's exit code, or null while it is still running.
 * Only meaningful for one-phase surfaces (spawnSurfaceFromScript), where
 * the launch script is the pane's own program; returns null otherwise so
 * callers fall back to the screen sentinel.
 */
export function readExitCode(surface: string): number | null {
  try {
    const out = execFileSync(
      "rex",
      ["-s", surface, "block", "call", "-b", surface, "process"],
      { encoding: "utf8", timeout: REX_TIMEOUT_MS },
    );
    const state = JSON.parse(out) as {
      last_exit?: { exit_code?: number } | null;
    };
    if (state.last_exit && typeof state.last_exit.exit_code === "number") {
      return state.last_exit.exit_code;
    }
    return null;
  } catch {
    // Block gone or call failed — caller falls back to screen scraping.
    return null;
  }
}

/** Test hook. */
export const __rexTest__ = { parseBlockId, tailLines, SPLIT_DIRECTIONS };
