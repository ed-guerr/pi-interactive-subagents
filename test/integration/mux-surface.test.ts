/**
 * Mux surface integration tests — run against every available backend
 * (tmux when the test runs inside tmux, Rex when it runs inside a Rex
 * terminal). Each iteration forces the backend via PI_SUBAGENT_MUX, which
 * also exercises the extension's backend-selection mechanism.
 *
 * Run inside tmux:
 *   tmux new-session 'npm test -- test/integration/mux-surface.test.ts'
 *
 * Run inside a Rex terminal:
 *   npm test -- test/integration/mux-surface.test.ts
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import {
  getAvailableBackends,
  getMuxInfo,
  ensureMuxFocused,
  waitForMuxReady,
  runTestCommand,
} from "./harness.ts";
import {
  getMuxBackend,
  createSurface,
  createSurfaceSplit,
  spawnSurfaceOnePhase,
  getExitProbe,
  sendCommand,
  sendLongCommand,
  readScreen,
  closeSurface,
  pollForExit,
} from "../../pi-extension/subagents/mux.ts";

/**
 * The pane that currently holds keyboard focus in the test's window.
 * tmux: the active pane. rex: the window's focused_block_id.
 */
function getFocusedPane(backend: string): string {
  if (backend === "rex") {
    const block = process.env.REX_BLOCK!;
    const view = JSON.parse(
      execFileSync("rex", ["-s", block, "api", "call", "session.view", "{}"], {
        encoding: "utf8",
      }),
    ) as {
      active_window_id?: string;
      windows?: { window_id: string; focused_block_id?: string }[];
    };
    const win = view.windows?.find((w) => w.window_id === view.active_window_id);
    return win?.focused_block_id ?? "";
  }
  return execFileSync("tmux", ["display-message", "-p", "#{pane_id}"], {
    encoding: "utf8",
  }).trim();
}

describe("Mux surface integration tests", () => {
  const backends = getAvailableBackends();

  before(async () => {
    for (const backend of backends) {
      const ready = await waitForMuxReady(backend);
      assert.ok(ready, `${backend} not ready`);
      ensureMuxFocused(backend);
    }
  });

  if (backends.length === 0) {
    it.skip("no mux backend available — run inside tmux or a Rex terminal", () => {});
    return;
  }

  for (const backend of backends) {
    describe(`[${backend}]`, () => {
      let testSurface: string;
      let splitSurfaces: string[] = [];

      before(() => {
        // Force the backend under test (also covers PI_SUBAGENT_MUX itself).
        process.env.PI_SUBAGENT_MUX = backend;
        assert.strictEqual(getMuxBackend(), backend);
        ensureMuxFocused(backend);
      });

      after(() => {
        for (const s of splitSurfaces) {
          try {
            closeSurface(s);
          } catch {}
        }
        splitSurfaces = [];
        if (testSurface) {
          try {
            closeSurface(testSurface);
          } catch {}
        }
      });

      it("creates a pane and executes commands", async () => {
        testSurface = createSurface("test-surface");
        assert.ok(
          testSurface.length > 0,
          "Surface id should not be empty",
        );

        // Verify command execution
        const output = await runTestCommand(
          backend,
          testSurface,
          'echo "TEST_COMMAND_WORKS"',
        );
        assert.ok(
          output.includes("TEST_COMMAND_WORKS"),
          `Command output not found in: ${output}`,
        );
      });

      it("creates a split in a specific direction", async () => {
        if (!testSurface) {
          testSurface = createSurface("test-surface");
        }

        const splitSurface = createSurfaceSplit("test-split", "down", testSurface);
        assert.ok(splitSurface.length > 0, "Split surface id should not be empty");
        splitSurfaces.push(splitSurface);

        const output = await runTestCommand(backend, splitSurface, "echo 'SPLIT_WORKS'");
        assert.ok(output.includes("SPLIT_WORKS"), "Split pane should execute commands");
      });

      it("reads screen content", async () => {
        if (!testSurface) {
          testSurface = createSurface("test-surface");
        }

        const output = await runTestCommand(backend, testSurface, 'echo "SCREEN_READ_TEST"');
        const screen = readScreen(testSurface);
        assert.ok(
          screen.includes("SCREEN_READ_TEST"),
          `Screen should contain test output. Screen: ${screen}`,
        );
      });

      it("sends long commands via script file", async () => {
        if (!testSurface) {
          testSurface = createSurface("test-surface");
        }

        const longCommand = `echo "LONG_TEST_OK_${"x".repeat(500)}_END"`;
        sendLongCommand(testSurface, longCommand);
        await new Promise((resolve) => setTimeout(resolve, 2000));

        const screen = readScreen(testSurface);
        assert.ok(
          screen.includes("LONG_TEST_OK_") && screen.includes("_END"),
          `Long command output not found. Screen: ${screen}`,
        );
      });

      it("polls for exit sentinel", async () => {
        if (!testSurface) {
          testSurface = createSurface("test-surface");
        }

        // Send a command that completes with the sentinel
        sendCommand(testSurface, 'echo "SENTINEL_TEST" && echo "__SUBAGENT_DONE_0__"');

        // Poll for the sentinel
        const result = await pollForExit(testSurface, new AbortController().signal, {
          interval: 500,
        });
        assert.strictEqual(result.reason, "sentinel");
        assert.strictEqual(result.exitCode, 0);
      });

      it("detects non-zero exit code from sentinel", async () => {
        if (!testSurface) {
          testSurface = createSurface("test-surface");
        }

        // Clear so the previous test's __SUBAGENT_DONE_0__ sentinel is out of
        // the capture window (the regex matches the first sentinel found).
        sendCommand(testSurface, "clear");
        await new Promise((resolve) => setTimeout(resolve, 500));

        sendCommand(testSurface, "echo '__SUBAGENT_DONE_42__'");
        const result = await pollForExit(testSurface, new AbortController().signal, {
          interval: 500,
        });
        assert.strictEqual(result.reason, "sentinel");
        assert.strictEqual(result.exitCode, 42);
      });

      it("does not steal keyboard focus on split", async () => {
        const info = getMuxInfo(backend);
        const focusedBefore = getFocusedPane(backend);

        // Create a new surface (right split off the parent)
        const newSurface = createSurface("focus-test");
        splitSurfaces.push(newSurface);

        await new Promise((resolve) => setTimeout(resolve, 500));
        const focusedAfter = getFocusedPane(backend);

        assert.strictEqual(
          focusedBefore,
          focusedAfter,
          `Focus changed after split: was ${focusedBefore}, now ${focusedAfter}`,
        );
      });

      it("maintains minimum pane sizes", async () => {
        const info = getMuxInfo(backend);
        // Create a few splits to stress the layout
        const sizes: { pane: string; width: number; height: number }[] = [];
        const preExistingSplits = splitSurfaces.length;
        for (let i = 0; i < 3; i++) {
          const s = createSurface(`min-size-${i}`);
          splitSurfaces.push(s);
        }

        await new Promise((resolve) => setTimeout(resolve, 1000));

        const minSize = Math.min(3, info.height - 4);
        if (backend === "rex") {
          const panes = [
            info.pane,
            ...splitSurfaces.slice(preExistingSplits),
          ];
          for (const pane of panes) {
            const size = JSON.parse(
              execFileSync("rex", ["-s", pane, "block", "call", "-b", pane, "size", "{}"], {
                encoding: "utf8",
              }),
            ) as { columns: number; rows: number };
            sizes.push({ pane, width: size.columns, height: size.rows });
          }
        } else {
          const windowId = `@${info.window}`;
          const panes = execFileSync("tmux", ["list-panes", "-t", windowId], {
            encoding: "utf8",
          }).trim();
          for (const line of panes.split("\n")) {
            const [pane, w, h] = line.split(" ");
            sizes.push({ pane, width: parseInt(w, 10), height: parseInt(h, 10) });
          }
        }

        for (const s of sizes) {
          assert.ok(
            s.width >= minSize && s.height >= minSize,
            `Pane ${s.pane} too small: ${s.width}x${s.height} (min: ${minSize})`,
          );
        }
      });
    });
  }

  // ── Rex-specific behavior ──

  if (backends.includes("rex")) {
    describe("[rex] backend-specific behavior", () => {
      let testSurface: string;
      const surfaces: string[] = [];

      before(() => {
        process.env.PI_SUBAGENT_MUX = "rex";
        ensureMuxFocused("rex");
      });

      after(() => {
        for (const s of surfaces) {
          try {
            closeSurface(s);
          } catch {}
        }
        if (testSurface) {
          try {
            closeSurface(testSurface);
          } catch {}
        }
      });

      it("labels the pane with the subagent name", () => {
        testSurface = createSurface("rex-label-test");
        const inspect = JSON.parse(
          execFileSync(
            "rex",
            ["-s", testSurface, "block", "inspect", testSurface, "--json"],
            { encoding: "utf8" },
          ),
        ) as { block: { label?: string } };
        assert.strictEqual(inspect.block.label, "rex-label-test");
      });

      it("keeps the exit sentinel intact in a narrow pane (--unwrap)", async () => {
        // Chain five right splits: the rightmost pane ends up a few columns
        // wide — narrower than the 19-char sentinel, which would wrap across
        // lines without --unwrap and break the regex match.
        let anchor = process.env.REX_BLOCK!;
        const chain: string[] = [];
        for (let i = 0; i < 5; i++) {
          const s = createSurfaceSplit("narrow", "right", anchor);
          surfaces.push(s);
          chain.push(s);
          anchor = s;
        }
        const narrow = chain[chain.length - 1];

        await new Promise((resolve) => setTimeout(resolve, 800));
        sendCommand(narrow, 'echo "__SUBAGENT_DONE_3__"');

        const result = await pollForExit(narrow, new AbortController().signal, {
          interval: 500,
        });
        assert.strictEqual(result.reason, "sentinel");
        assert.strictEqual(result.exitCode, 3);
      });

      it("one-phase spawn runs the script as the pane program and exposes its exit code", async () => {
        const surface = spawnSurfaceOnePhase("one-phase-test", "echo one-phase-ran; exit 42", {
          scriptPreamble: "# one-phase regression test",
        });
        surfaces.push(surface);
        // The block is created with --keep-open, so it exists immediately.
        assert.ok(surface.startsWith("block:"), `expected a block id, got ${surface}`);

        // Wait for the (trivial) script to finish, then read the pane's real
        // exit code via the process.last_exit probe.
        let code: number | null = null;
        for (let i = 0; i < 20; i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const probe = getExitProbe();
          code = probe ? probe(surface) : null;
          if (code !== null) break;
        }
        assert.strictEqual(code, 42, "exit probe should return the script's exit code");

        // pollForExit with the probe resolves on the exit code (fast path).
        // The probe path reports reason "sentinel" (a legitimate completion
        // signal) with the probed exit code.
        const result = await pollForExit(surface, new AbortController().signal, {
          interval: 250,
          exitProbe: getExitProbe() ?? undefined,
        });
        assert.strictEqual(result.reason, "sentinel");
        assert.strictEqual(result.exitCode, 42);
      });
    });
  }
});
