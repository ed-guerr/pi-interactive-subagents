#!/usr/bin/env node
// Invoked only by the generated private shim with an explicit absolute Node path.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const bad = () => { process.stderr.write("Test probe failed; retain artifacts and reconcile before another launch.\n"); process.exitCode = 125; };
const token = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const digest = data => createHash("sha256").update(data).digest("hex");
let config;
try { config = JSON.parse(readFileSync(process.argv[2], "utf8")); } catch { bad(); }
if (config) {
  const attemptId = process.env.PI_SUBAGENT_ID;
  const name = process.env.PI_SUBAGENT_NAME;
  const session = process.env.PI_SUBAGENT_SESSION;
  if (config.version !== 1 || !token.test(config.runId ?? "") || !token.test(attemptId ?? "") || attemptId === "." || attemptId === ".." || !token.test(name ?? "") || name === "." || name === ".." || !session || !isAbsolute(session) || session.length > 4096 || /[\x00-\x1f\x7f]/.test(session)) {
    bad();
  } else {
    const lock = join(config.runDir, "active.lock");
    const recordPath = join(config.runDir, `${attemptId}.json`);
    const tmpPath = join(config.runDir, `.${attemptId}.${process.pid}.tmp`);
    const record = { version: 1, runId: config.runId, attemptId, name, sessionSha256: digest(session), cliSha256: config.cliSha256, wrapperPid: process.pid, phase: "starting" };
    let initialized = false;
    let lockStat;
    const lockData = JSON.stringify({ version: 1, runId: config.runId, attemptId, wrapperPid: process.pid, token: randomBytes(32).toString("hex") });
    try {
      const fd = openSync(lock, "wx", 0o600);
      try { writeFileSync(fd, lockData); lockStat = fstatSync(fd); } finally { closeSync(fd); }
      writeFileSync(recordPath, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      initialized = true;
    } catch { bad(); }
    if (initialized) {
      let persistenceFault = false;
      const update = () => {
        try {
          writeFileSync(tmpPath, JSON.stringify(record), { flag: "wx", mode: 0o600 });
          renameSync(tmpPath, recordPath);
          return true;
        } catch { persistenceFault = true; bad(); return false; }
      };
      const fail = code => {
        if (persistenceFault) { bad(); return; }
        record.phase = "spawn-error";
        record.errorCode = code;
        update();
        bad();
      };
      let valid = true;
      try {
        if (realpathSync(process.env.PI_CODING_AGENT_DIR ?? "") !== config.profile) { fail("PROFILE_MISMATCH"); valid = false; }
      } catch { fail("PROFILE_MISMATCH"); valid = false; }
      const args = process.argv.slice(3);
      const models = args.flatMap((arg, i) => arg === "--model" ? [args[i + 1]] : arg.startsWith("--model=") ? [arg.slice(8)] : []);
      if (valid && (models.length !== 1 || models[0] !== config.model)) { fail("MODEL_MISMATCH"); valid = false; }
      if (valid) {
        try {
          if (realpathSync(config.cliPath) !== config.cliPath || digest(readFileSync(config.cliPath)) !== config.cliSha256) { fail("CLI_MISMATCH"); valid = false; }
        } catch { fail("CLI_MISMATCH"); valid = false; }
      }
      if (valid && !persistenceFault) {
        let child;
        try { child = spawn(config.cliPath, args, { stdio: "inherit" }); }
        catch { fail("SPAWN_ERROR"); }
        if (child) {
          child.once("spawn", () => { record.rootPid = child.pid; update(); });
          child.once("error", error => { fail(/^[A-Z0-9_]{1,64}$/.test(error.code ?? "") ? error.code : "SPAWN_ERROR"); });
          child.once("exit", (code, signal) => {
            if (persistenceFault) { bad(); return; }
            if (!Number.isInteger(child.pid) || !((Number.isInteger(code) && code >= 0 && code <= 255 && signal === null) || (code === null && typeof signal === "string" && /^SIG[A-Z0-9]+$/.test(signal)))) {
              record.phase = "unknown";
              update(); bad(); return;
            }
            record.rootPid = child.pid;
            record.phase = "exit-observed";
            record.exitCode = code;
            record.signal = signal;
            if (!update() || persistenceFault) { bad(); return; }
            try {
              const current = lstatSync(lock);
              if (!current.isFile() || current.ino !== lockStat.ino || current.dev !== lockStat.dev || readFileSync(lock, "utf8") !== lockData) throw new Error("lock ownership mismatch");
              unlinkSync(lock);
            } catch { bad(); return; }
            process.exitCode = code === null ? 128 : code;
          });
        }
      }
    }
  }
}
