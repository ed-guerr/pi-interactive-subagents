/** Inert preparation only. This plan is not evidence of a running or owned server. */
import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { accessSync, chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRoutingBootstrapEnvironment, buildRoutingEnvironment, prepareRouting } from "./routing.ts";

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const anchorSource = fileURLToPath(new URL("./owned-tmux-anchor.mjs", import.meta.url));
type Category = "cancellation" | "deadline" | "ownership" | "metadata" | "client" | "persistence" | "server-exit";
class ContextFault extends Error {
  readonly category: Category;
  constructor(category: Category, message: string, cause?: unknown) { super(message, { cause }); this.category = category; }
}

type Options = { contextRoot: string; runId: string; profile: string; nodePath: string; nodeSha256: string; clientPath: string; clientSha256: string; timeoutMs: number };
export type OwnedTmuxPlan = Readonly<{
  contextRoot: string; runId: string; nonce: string; privateBin: string; home: string;
  fixture: string; state: string; socket: string; config: string; configSha256: string; journal: string;
  node: Readonly<{ path: string; sha256: string }>;
  anchor: Readonly<{ script: string; sha256: string; ready: string; release: string }>;
  foreground: Readonly<{ executable: string; sha256: string; args: readonly string[] }>;
  environment: Readonly<Record<string, string>>;
}>;
function overlaps(a: string, b: string) {
  const within = (x: string, y: string) => { const r = relative(x, y); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  return within(a, b) || within(b, a);
}
export function prepareOwnedTmuxPlan(o: Options): OwnedTmuxPlan {
  if (typeof o.runId !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(o.runId)) throw new Error("Invalid run identity");
  if (typeof o.contextRoot !== "string" || !isAbsolute(o.contextRoot) || !/^[A-Za-z0-9/._-]+$/.test(o.contextRoot)) throw new Error("Invalid context root path");
  const parent = dirname(o.contextRoot);
  const ps = statSync(parent);
  if (realpathSync(parent) !== parent || !ps.isDirectory() || (ps.mode & 0o077) || (process.getuid && ps.uid !== process.getuid()) || join(parent, basename(o.contextRoot)) !== o.contextRoot) throw new Error("Context parent must be canonical, owned and private");
  if (typeof o.profile !== "string" || !isAbsolute(o.profile) || realpathSync(o.profile) !== o.profile || !statSync(o.profile).isDirectory()) throw new Error("Profile must be an existing canonical directory");
  if (overlaps(o.profile, o.contextRoot)) throw new Error("Profile and context root must be isolated");
  const privateBin = join(o.contextRoot, "bin"), home = join(o.contextRoot, "home"), fixture = join(o.contextRoot, "fixture"), state = join(o.contextRoot, "state");
  const socket = join(state, "s"), config = join(state, "tmux.conf"), journal = join(state, "journal.json");
  if (Buffer.byteLength(socket) > 100) throw new Error("Owned socket path is too long");
  let created = false;
  try {
    mkdirSync(o.contextRoot, { mode: 0o700 }); created = true;
    for (const p of [privateBin, home, fixture, state]) mkdirSync(p, { mode: 0o700 });
    const nonce = randomBytes(16).toString("hex");
    writeFileSync(journal, JSON.stringify({ version: 1, phase: "preparing", runId: o.runId, nonce }), { flag: "wx", mode: 0o600 });
    prepareRouting({ privateBin, home, profile: o.profile, socket, nodePath: o.nodePath, nodeSha256: o.nodeSha256, clientPath: o.clientPath, clientSha256: o.clientSha256, timeoutMs: o.timeoutMs, backend: "tmux" });
    const environment = Object.freeze(buildRoutingBootstrapEnvironment({ privateBin, home, profile: o.profile, backend: "tmux" }));
    const anchorScript = join(state, "anchor.mjs");
    copyFileSync(anchorSource, anchorScript, constants.COPYFILE_EXCL);
    chmodSync(anchorScript, 0o600);
    const anchorSha256 = digest(anchorScript);
    if (anchorSha256 !== digest(anchorSource)) throw new Error("Anchor copy fingerprint mismatch");
    // Context paths are restricted above, so tmux config quoting cannot inject commands.
    const bash = realpathSync("/bin/bash");
    writeFileSync(config, `set-option -s @owned_nonce '${nonce}'\nset-option -g update-environment ''\nset-option -g default-shell '${bash}'\nset-option -g default-command 'exec ${privateBin}/bash --noprofile --norc'\nset-option -g default-size 200x60\nset-window-option -g window-size manual\nset-window-option -g remain-on-exit on\n`, { flag: "wx", mode: 0o600 });
    const temporary = join(state, "journal.prepared.tmp");
    writeFileSync(temporary, JSON.stringify({ version: 1, phase: "prepared", runId: o.runId, nonce }), { flag: "wx", mode: 0o600 });
    renameSync(temporary, journal);
    const args = Object.freeze(["-D", "-S", socket, "-f", config]);
    return Object.freeze({ contextRoot: o.contextRoot, runId: o.runId, nonce, privateBin, home, fixture, state, socket, config, configSha256: digest(config), journal, node: Object.freeze({ path: o.nodePath, sha256: o.nodeSha256 }), anchor: Object.freeze({ script: anchorScript, sha256: anchorSha256, ready: join(state, "anchor-ready.json"), release: join(state, "anchor-release.json") }), foreground: Object.freeze({ executable: o.clientPath, sha256: o.clientSha256, args }), environment });
  } catch (cause) {
    throw new Error(created ? `Owned tmux preparation failed; retain context ${o.contextRoot}` : `Owned tmux context could not be exclusively created; retain existing context ${o.contextRoot}`, { cause });
  }
}

type Pane = { session: string; window: string; pane: string; pid: number | null; active: boolean; width: number; height: number; dead: boolean; status: number | null; signal: number | null; command: string };
const paneFormat = ["#{session_id}", "#{window_id}", "#{pane_id}", "#{pane_pid}", "#{pane_active}", "#{pane_width}", "#{pane_height}", "#{pane_dead}", "#{pane_dead_status}", "#{pane_dead_signal}", "#{pane_current_command}"].join("|");
const createFormat = ["#{socket_path}", "#{pid}", "#{session_id}", "#{window_id}", "#{pane_id}", "#{pane_pid}"].join("|");
const positive = (s: string) => /^[1-9][0-9]*$/.test(s) && Number.isSafeInteger(Number(s));
const identity = (s: string, prefix: string) => s?.startsWith(prefix) && /^(?:0|[1-9][0-9]*)$/.test(s.slice(1)) && Number.isSafeInteger(Number(s.slice(1)));
const optionalNumber = (s: string) => s === "" || (/^(?:0|[1-9][0-9]*)$/.test(s) && Number.isSafeInteger(Number(s)));
function parsePanes(output: string): Pane[] {
  if (!output.endsWith("\n")) throw new Error("Incomplete pane metadata");
  const ids = new Set<string>();
  return output.slice(0, -1).split("\n").map(line => {
    const fields = line.split("|");
    const [session, window, pane, pid, active, width, height, dead, status, signal, command] = fields;
    if (fields.length !== 11 || !identity(session, "$") || !identity(window, "@") || !identity(pane, "%") || ids.has(pane) || !(positive(pid) || (dead === "1" && pid === "")) || !positive(width) || !positive(height) || !["0", "1"].includes(active) || !["0", "1"].includes(dead) || !optionalNumber(status) || !optionalNumber(signal) || (dead === "0" && (status !== "" || signal !== "")) || !/^[A-Za-z0-9._+-]{0,128}$/.test(command)) throw new Error("Malformed pane metadata");
    ids.add(pane);
    return { session, window, pane, pid: pid === "" ? null : Number(pid), active: active === "1", width: Number(width), height: Number(height), dead: dead === "1", status: status === "" ? null : Number(status), signal: signal === "" ? null : Number(signal), command };
  });
}

/** Own one directly spawned server. Failure is terminal and retains all context. */
export async function startOwnedTmuxContext(plan: OwnedTmuxPlan, options: { timeoutMs: number; signal?: AbortSignal }) {
  try { return await startOwnedTmuxContextInternal(plan, options); }
  catch (cause) {
    const detail = cause instanceof Error && cause.message.startsWith("Owned tmux ") ? cause.message : "Owned tmux start failed; retain context";
    throw new Error(`${detail} (run ${plan?.runId}, context ${plan?.contextRoot})`, { cause });
  }
}
async function startOwnedTmuxContextInternal(plan: OwnedTmuxPlan, options: { timeoutMs: number; signal?: AbortSignal }) {
  const ms = options?.timeoutMs;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 60000) throw new Error("Invalid owned tmux timeout");
  if (options.signal?.aborted) throw new Error("Owned tmux start cancelled before launch");
  const paths = [plan.contextRoot, plan.privateBin, plan.home, plan.fixture, plan.state];
  for (const p of paths) {
    const st = lstatSync(p);
    if (realpathSync(p) !== p || !st.isDirectory() || (st.mode & 0o7777) !== 0o700 || (process.getuid && st.uid !== process.getuid())) throw new Error("Owned tmux directory ownership or path mismatch");
  }
  if (plan.privateBin !== join(plan.contextRoot, "bin") || plan.home !== join(plan.contextRoot, "home") || plan.fixture !== join(plan.contextRoot, "fixture") || plan.state !== join(plan.contextRoot, "state") || plan.socket !== join(plan.state, "s") || plan.config !== join(plan.state, "tmux.conf") || plan.journal !== join(plan.state, "journal.json") || JSON.stringify(plan.foreground.args) !== JSON.stringify(["-D", "-S", plan.socket, "-f", plan.config])) throw new Error("Owned tmux plan path mismatch");
  const checkFile = (p: string) => { const st = lstatSync(p); if (!st.isFile() || (st.mode & 0o7777) !== 0o600 || (process.getuid && st.uid !== process.getuid())) throw new Error("Owned tmux file ownership or mode mismatch"); return st; };
  if (plan.anchor.script !== join(plan.state, "anchor.mjs") || plan.anchor.ready !== join(plan.state, "anchor-ready.json") || plan.anchor.release !== join(plan.state, "anchor-release.json")) throw new Error("Owned tmux anchor path mismatch");
  checkFile(plan.anchor.script);
  if (digest(plan.anchor.script) !== plan.anchor.sha256 || digest(anchorSource) !== plan.anchor.sha256) throw new Error("Owned tmux anchor fingerprint mismatch");
  checkFile(plan.config);
  if (digest(plan.config) !== plan.configSha256) throw new Error("Owned tmux config fingerprint mismatch");
  for (const exe of [plan.node, { path: plan.foreground.executable, sha256: plan.foreground.sha256 }]) {
    if (realpathSync(exe.path) !== exe.path || !statSync(exe.path).isFile() || digest(exe.path) !== exe.sha256) throw new Error("Owned tmux executable fingerprint mismatch");
    accessSync(exe.path, constants.X_OK);
  }
  if (overlaps(plan.contextRoot, plan.environment.PI_CODING_AGENT_DIR)) throw new Error("Owned tmux profile must be outside context root");
  const env = buildRoutingBootstrapEnvironment({ home: plan.home, privateBin: plan.privateBin, profile: plan.environment.PI_CODING_AGENT_DIR, backend: "tmux" });
  if (JSON.stringify(env) !== JSON.stringify(plan.environment)) throw new Error("Owned tmux bootstrap environment mismatch");
  const manifest = JSON.parse(readFileSync(join(plan.privateBin, ".routing.json"), "utf8"));
  const routing = JSON.parse(Buffer.from(manifest.config, "base64").toString());
  if (routing.backend !== "tmux" || routing.socket !== plan.socket || routing.nodePath !== plan.node.path || routing.nodeSha256 !== plan.node.sha256 || routing.clientPath !== plan.foreground.executable || routing.clientSha256 !== plan.foreground.sha256) throw new Error("Owned tmux routing and plan mismatch");
  const initial = JSON.stringify({ version: 1, phase: "prepared", runId: plan.runId, nonce: plan.nonce });
  let journalStat = checkFile(plan.journal);
  let saved = readFileSync(plan.journal, "utf8");
  if (saved !== initial || !/^[a-f0-9]{32}$/.test(plan.nonce)) throw new Error("Owned tmux journal phase or identity mismatch");
  try { lstatSync(plan.socket); throw new Error("Owned tmux socket already exists; retain context"); }
  catch (error: any) { if (error?.code !== "ENOENT") throw error; }
  // A permanently retained exclusive start claim prevents a second attempt, including after crash.
  const lock = join(plan.state, "start.lock");
  try { writeFileSync(lock, plan.nonce, { flag: "wx", mode: 0o600 }); }
  catch (cause) { throw new Error("Owned tmux start already claimed; retain context", { cause }); }
  const lockStat = checkFile(lock);
  function checkClaim() {
    const current = checkFile(lock);
    if (current.dev !== lockStat.dev || current.ino !== lockStat.ino || readFileSync(lock, "utf8") !== plan.nonce) throw new Error("Owned tmux start claim replaced or modified");
  }
  let sequence = 0;
  let currentOperation = "start";
  let failureInfo: { category: Category; operation: string } | undefined;
  let serverPid: number | undefined;
  let session = "", window = "", anchor = "", rootPid = 0;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  function checkJournal() {
    try {
      const current = checkFile(plan.journal);
      if (current.dev !== journalStat.dev || current.ino !== journalStat.ino || readFileSync(plan.journal, "utf8") !== saved) throw new Error("Journal identity mismatch");
    } catch (cause) { throw new ContextFault("persistence", "Owned tmux journal replaced or modified", cause); }
  }
  function persist(phase: string) {
    try {
    checkClaim(); checkJournal();
    const next = JSON.stringify({ version: 1, phase, runId: plan.runId, nonce: plan.nonce, ...(serverPid === undefined ? {} : { serverPid }), ...(anchor ? { anchor: { session, window, pane: anchor, rootPid } } : {}), ...(exit ? { serverExit: exit } : {}), ...(phase === "unknown" && failureInfo ? { failure: failureInfo } : {}) });
    const tmp = join(plan.state, `journal.${++sequence}.tmp`);
    writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
    renameSync(tmp, plan.journal); saved = next; journalStat = checkFile(plan.journal);
    } catch (cause) { throw new ContextFault("persistence", "Owned tmux journal persistence failed", cause); }
  }
  try { persist("starting"); } catch (cause) { throw new Error("Owned tmux starting persistence failed; retain context", { cause }); }
  let phase: "starting" | "ready" | "closing" | "unknown" | "closed" = "starting";
  let failure: unknown;
  const clientAbort = new AbortController();
  const onAbort = () => unknown(new ContextFault("cancellation", "Owned tmux operation cancelled"));
  const unknown = (cause: unknown) => {
    if (phase === "unknown" || phase === "closed") return;
    phase = "unknown"; failure = cause;
    failureInfo = { category: cause instanceof ContextFault ? cause.category : "metadata", operation: currentOperation };
    options.signal?.removeEventListener("abort", onAbort);
    clientAbort.abort();
    try { persist("unknown"); } catch (error) { failure = new AggregateError([cause, error], "Owned tmux uncertainty persistence failed"); }
  };
  let child;
  try { child = spawn(plan.foreground.executable, [...plan.foreground.args], { env, stdio: "ignore" }); }
  catch (cause) { unknown(new ContextFault("server-exit", "Owned tmux spawn failed", cause)); throw new Error("Owned tmux spawn failed; retain context", { cause: failure }); }
  serverPid = child.pid;
  child.on("error", cause => unknown(new ContextFault("server-exit", "Owned tmux spawn failed", cause)));
  child.on("exit", (code, signal) => {
    exit = { code, signal };
    if (phase === "unknown") {
      try { persist("unknown"); } catch (error) { failure = new AggregateError([failure, error], "Owned tmux exit persistence failed"); }
    } else if (phase !== "closing" && phase !== "closed") unknown(new ContextFault("server-exit", "Owned tmux server exited unexpectedly"));
  });
  child.unref();
  try { persist("starting"); } catch (cause) { unknown(cause); throw new Error("Owned tmux server identity persistence failed; retain context", { cause: failure }); }
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const check = () => { if (phase === "unknown") throw new Error("Owned tmux outcome unknown; retain context", { cause: failure }); if (phase === "closed") throw new Error("Owned tmux context is closed"); };
  const deadline = () => Date.now() + ms;
  const remaining = (until: number) => { check(); const n = until - Date.now(); if (n <= 0) throw new ContextFault("deadline", "Owned tmux deadline exceeded"); return n; };
  const pause = async (until: number) => { const n = remaining(until); await new Promise(resolve => setTimeout(resolve, Math.min(20, n))); };
  const rpc = (args: string[], until: number): Promise<string> => new Promise((resolve, reject) => {
    let n: number;
    try { n = remaining(until); } catch (error) { reject(error); return; }
    execFile(join(plan.privateBin, "tmux"), args, { env, timeout: n, signal: clientAbort.signal, maxBuffer: 65536, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(new ContextFault(Date.now() >= until ? "deadline" : "client", "Owned tmux client failed; remote outcome uncertain", error)); else { try { check(); resolve(stdout); } catch (cause) { reject(cause); } }
    });
  });
  const owner = async (until: number) => {
    try {
      checkClaim(); checkJournal(); checkFile(plan.config); checkFile(plan.anchor.script);
      if (digest(plan.config) !== plan.configSha256 || digest(plan.anchor.script) !== plan.anchor.sha256) throw new Error("fingerprint changed");
      buildRoutingBootstrapEnvironment({ home: plan.home, privateBin: plan.privateBin, profile: env.PI_CODING_AGENT_DIR, backend: "tmux" });
    } catch (cause) { if (cause instanceof ContextFault) throw cause; throw new ContextFault("ownership", "Owned tmux ownership or artifact validation failed", cause); }
    const nonce = await rpc(["show-options", "-s", "-v", "@owned_nonce"], until);
    const pid = await rpc(["display-message", "-p", "#{pid}"], until);
    if (nonce !== `${plan.nonce}\n` || !child.pid || pid !== `${child.pid}\n`) throw new ContextFault("ownership", "Owned tmux server identity mismatch");
  };
  let readyStat: ReturnType<typeof lstatSync> | undefined;
  const verifyAnchor = () => {
    try {
      checkFile(plan.anchor.script);
      if (digest(plan.anchor.script) !== plan.anchor.sha256) throw new Error("Anchor fingerprint changed");
      const st = checkFile(plan.anchor.ready);
      if (readyStat && (st.dev !== readyStat.dev || st.ino !== readyStat.ino)) throw new Error("Anchor handshake replaced");
      const expected = JSON.stringify({ version: 1, runId: plan.runId, nonce: plan.nonce, pid: rootPid });
      if (readFileSync(plan.anchor.ready, "utf8") !== expected) throw new Error("Anchor handshake identity mismatch");
      try { lstatSync(join(plan.state, "anchor-invalid.json")); throw new Error("Anchor rejected control"); }
      catch (error: any) { if (error?.code !== "ENOENT") throw error; }
      readyStat ??= st;
    } catch (cause) { throw new ContextFault("ownership", "Owned tmux anchor identity mismatch", cause); }
  };
  const panes = async (until: number) => {
    await owner(until);
    const result = parsePanes(await rpc(["list-panes", "-a", "-F", paneFormat], until));
    if (!result.length || result.some(p => p.session !== session || p.window !== window) || result.filter(p => p.active).length !== 1 || !result.some(p => p.pane === anchor && (p.pid === rootPid || (p.dead && p.pid === null)))) throw new ContextFault("ownership", "Owned tmux pane ownership mismatch");
    return result;
  };
  let busy = false;
  const operation = async <T>(name: string, fn: (until: number) => Promise<T>): Promise<T> => {
    try { check(); if (phase !== "ready" || busy) throw new Error("Owned tmux context not ready or operation pending"); }
    catch (cause) { throw new Error(`Owned tmux operation ${phase === "unknown" ? "unknown" : "unavailable"} (run ${plan.runId}, context ${plan.contextRoot})`, { cause }); }
    busy = true; currentOperation = name;
    try { return await fn(deadline()); }
    catch (cause) { unknown(cause); throw new Error(`Owned tmux operation uncertain; retain context (run ${plan.runId}, context ${plan.contextRoot})`, { cause: failure }); }
    finally { busy = false; if (phase === "ready") currentOperation = "idle"; }
  };
  try {
    const until = deadline();
    for (;;) {
      remaining(until);
      try { lstatSync(plan.socket); break; }
      catch (error: any) { if (error?.code !== "ENOENT") throw error; }
      await pause(until);
    }
    currentOperation = "verify-server"; await owner(until);
    currentOperation = "create-anchor";
    const out = await rpc(["new-session", "-d", "-s", `owned_${plan.nonce}`, "-x", "200", "-y", "60", "-c", plan.fixture, "-P", "-F", createFormat, plan.node.path, plan.anchor.script, plan.state, plan.runId, plan.nonce], until);
    if (!out.endsWith("\n")) throw new Error("Incomplete create receipt");
    const fields = out.slice(0, -1).split("|");
    const [socket, pid, s, w, p, root] = fields;
    if (fields.length !== 6 || socket !== plan.socket || pid !== String(child.pid) || !identity(s, "$") || !identity(w, "@") || !identity(p, "%") || !positive(root)) throw new Error("Invalid create receipt");
    session = s; window = w; anchor = p; rootPid = Number(root);
    persist("starting");
    currentOperation = "anchor-ready";
    for (;;) {
      remaining(until);
      try { lstatSync(plan.anchor.ready); break; }
      catch (error: any) { if (error?.code !== "ENOENT") throw error; }
      await pause(until);
    }
    verifyAnchor();
    try { lstatSync(plan.anchor.release); throw new ContextFault("ownership", "Unexpected anchor release"); }
    catch (error: any) { if (error?.code !== "ENOENT") throw error; }
    const observed = await panes(until);
    if (observed.length !== 1 || !observed[0].active || observed[0].dead) throw new Error("Invalid anchor metadata");
    verifyAnchor();
    const environment = Object.freeze(buildRoutingEnvironment({ home: plan.home, privateBin: plan.privateBin, profile: env.PI_CODING_AGENT_DIR, backend: "tmux", anchors: { TMUX: `${socket},${pid},${s.slice(1)}`, TMUX_PANE: anchor } }));
    check(); persist("ready"); phase = "ready"; currentOperation = "idle";
    return Object.freeze({
      environment,
      attest: (surface?: string) => operation("attest", async until => { const all = await panes(until); if (surface !== undefined && !all.some(pane => pane.pane === surface)) throw new Error("Surface not in owned window"); return true; }),
      inspect: () => operation("inspect", async until => { const all = await panes(until); return { window, focus: all.find(pane => pane.active)!.pane, anchor, sizes: all.map(pane => ({ pane: pane.pane, width: pane.width, height: pane.height })) }; }),
      inspectProgram: (surface: string) => operation("inspectProgram", async until => { const pane = (await panes(until)).find(p => p.pane === surface); if (!pane) throw new Error("Surface not in owned window"); if (!pane.dead) return { surface, state: "running" as const }; if (pane.signal !== null || pane.status === null) return { surface, state: "unknown" as const }; return { surface, state: "exited" as const, exitCode: pane.status }; }),
      close: () => operation("close", async until => {
        let all = await panes(until);
        if (all.length !== 1 || all[0].pane !== anchor || !all[0].active || all[0].dead || all[0].pid !== rootPid) throw new ContextFault("ownership", "Extra panes or anchor state prevents cleanup");
        verifyAnchor(); checkClaim(); checkJournal();
        const request = JSON.stringify({ version: 1, runId: plan.runId, nonce: plan.nonce, pid: rootPid });
        const temporary = join(plan.state, "anchor-release.tmp");
        try {
          writeFileSync(temporary, request, { flag: "wx", mode: 0o600 });
          const original = checkFile(temporary);
          if (readFileSync(temporary, "utf8") !== request) throw new Error("Release content changed");
          linkSync(temporary, plan.anchor.release);
          const source = checkFile(temporary), target = checkFile(plan.anchor.release);
          if (source.dev !== original.dev || source.ino !== original.ino || target.dev !== original.dev || target.ino !== original.ino || readFileSync(temporary, "utf8") !== request) throw new Error("Release identity changed");
          unlinkSync(temporary);
        } catch (cause) { throw new ContextFault("persistence", "Owned tmux anchor release uncertain", cause); }
        for (;;) { all = await panes(until); verifyAnchor(); if (all.length !== 1) throw new Error("Extra pane prevents cleanup"); if (all[0].dead) break; await pause(until); }
        if (all[0].status !== 0 || all[0].signal !== null) throw new Error("Anchor root exit not confirmed successful");
        await owner(until); await rpc(["kill-session", "-t", session], until);
        check(); checkClaim(); phase = "closing";
        if (!child.kill("SIGTERM")) throw new Error("Owned server signal not accepted");
        while (!exit) await pause(until);
        if (exit.signal !== "SIGTERM" && exit.code !== 0) throw new Error("Owned server exit abnormal");
        persist("closed"); phase = "closed"; options.signal?.removeEventListener("abort", onAbort);
      }),
    });
  } catch (cause) { unknown(cause); throw new Error("Owned tmux start uncertain; retain context", { cause: failure ?? cause }); }
}
