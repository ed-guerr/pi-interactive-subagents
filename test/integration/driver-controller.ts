/** Bounded owner of one directly spawned test driver; never supervises descendants. */
import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { validateRoutingEnvironment } from "./routing.ts";

type Options = { nodePath: string; runnerPath: string; modulePath: string; reportPath: string; controllerPath: string; timeoutMs: number; graceMs: number; environment?: Record<string, string> };
export async function runOwnedDriver(options: Options): Promise<{ phase: string; exitObserved: true; exitCode: number | null; signal: NodeJS.Signals | null; reportStatus: string }> {
  for (const [name, path] of Object.entries({ nodePath: options.nodePath, runnerPath: options.runnerPath, modulePath: options.modulePath, reportPath: options.reportPath, controllerPath: options.controllerPath })) {
    if (typeof path !== "string" || !isAbsolute(path) || /[\x00-\x1f]/.test(path)) throw new Error(`${name} must be an absolute path`);
  }
  if (options.reportPath === options.controllerPath) throw new Error("Driver and controller reports must differ");
  for (const ms of [options.timeoutMs, options.graceMs]) if (!Number.isSafeInteger(ms) || ms < 1 || ms > 60000) throw new Error("Driver deadline and grace must be positive bounded milliseconds");
  const environment = options.environment === undefined ? {} : validateRoutingEnvironment(options.environment);
  accessSync(options.nodePath, constants.X_OK);
  const path = options.controllerPath;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(path, JSON.stringify({ version: 1, phase: "starting" }), { flag: "wx", mode: 0o600 });
  const persist = (record: object) => {
    writeFileSync(tmp, JSON.stringify({ version: 1, ...record }), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  };
  return await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(options.nodePath, [options.runnerPath, options.modulePath, options.reportPath, String(options.timeoutMs + options.graceMs * 3)], { stdio: "ignore", env: environment });
    } catch (cause) { reject(new Error("Driver spawn failed; retain controller evidence", { cause })); return; }
    let finished = false, deadline = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => { if (timer) clearTimeout(timer); child.removeListener("exit", onExit); };
    const fail = (message: string, cause?: unknown) => {
      if (finished) return;
      finished = true; cleanup(); child.unref();
      reject(new Error(message, { cause }));
    };
    const reportStatus = () => {
      let raw: string;
      try { raw = readFileSync(options.reportPath, "utf8"); }
      catch (error: any) { if (error?.code === "ENOENT") return "missing"; throw error; }
      try {
        const report = JSON.parse(raw);
        return report?.version === 1 && report.driverPid === child.pid && ["starting", "completed", "failed", "deadline"].includes(report.phase) ? report.phase : "invalid";
      } catch { return "invalid"; }
    };
    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (finished) return;
      try {
        const status = reportStatus();
        const phase = deadline ? "deadline-exit-observed" : "exit-observed";
        persist({ phase, driverPid: child.pid, exitCode, signal, reportStatus: status });
        finished = true; cleanup();
        resolve({ phase: deadline ? "deadline" : "exit-observed", exitObserved: true, exitCode, signal, reportStatus: status });
      } catch (cause) { fail("Driver exit or report persistence uncertain; retain evidence", cause); }
    };
    child.once("error", cause => {
      try { persist({ phase: "spawn-error" }); }
      catch (error) { fail("Driver spawn and evidence persistence failed; retain evidence", error); return; }
      fail("Driver spawn failed; retain evidence", cause);
    });
    child.once("exit", onExit);
    timer = setTimeout(() => {
      if (finished) return;
      deadline = true;
      try { persist({ phase: "deadline", driverPid: child.pid }); }
      catch (cause) { fail("Driver deadline evidence could not be persisted; driver outcome unknown", cause); return; }
      try { if (!child.kill("SIGTERM")) throw new Error("SIGTERM not accepted"); }
      catch (cause) { fail("Owned driver termination uncertain; retain evidence", cause); return; }
      timer = setTimeout(() => {
        if (finished) return;
        try { persist({ phase: "deadline-escalation", driverPid: child.pid }); }
        catch (cause) { fail("Driver escalation evidence could not be persisted; outcome unknown", cause); return; }
        try { if (!child.kill("SIGKILL")) throw new Error("SIGKILL not accepted"); }
        catch (cause) { fail("Owned driver escalation uncertain; retain evidence", cause); return; }
        timer = setTimeout(() => fail("Owned driver exit was not observed after escalation; retain evidence"), options.graceMs);
      }, options.graceMs);
    }, options.timeoutMs);
  });
}
