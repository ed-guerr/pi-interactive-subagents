/** Test-only private Rex preparation and same-process foreground controller. */
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { openOwnedClaimJournal } from "./owned-claim-journal.ts";
import { decodeRexIdentity, decodeRexReceipt, type RexAnchor } from "./rex-metadata.ts";
import { requestRexIdentity, requestRexIdleStop, requestRexAnchorCreate, RexClientFault } from "./rex-identity-client.ts";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRoutingBootstrapEnvironment, prepareRouting } from "./routing.ts";

const anchorSource = fileURLToPath(new URL("./owned-tmux-anchor.mjs", import.meta.url));
const consumerSource = fileURLToPath(new URL("./owned-rex-anchor.mjs", import.meta.url));
const runnerSource = fileURLToPath(new URL("./routing-runner.mjs", import.meta.url));
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
// Prepared-plan provenance is deliberately process-local: restart/adoption is unsupported.
const prepared = new WeakMap<object, Readonly<{ routing: string; anchorRouting?: string; consumerSourceMode?: number; runnerSourceMode?: number }>>();
function sourceMode(path: string) {
  const st = lstatSync(path);
  if (!st.isFile() || realpathSync(path) !== path || (process.getuid && st.uid !== process.getuid())) throw new Error(`Owned Rex source type, path or owner mismatch: ${path}`);
  return st.mode & 0o7777;
}
type Options = { contextRoot: string; runId: string; profile: string; nodePath: string; nodeSha256: string; clientPath: string; clientSha256: string; timeoutMs: number; anchorConsumer?: { version: 1; lifetimeMs: number } };
type Consumer = Readonly<{ privateBin: string; config: string; configSha256: string; runnerSource: string; runner: string; runnerSha256: string; lifetimeMs: number }>;
export type OwnedRexPlan = Readonly<{
  contextRoot: string; runId: string; nonce: string; privateBin: string; home: string; fixture: string; state: string; blockDir: string;
  socket: string; config: string; configSha256: string; journal: string;
  node: Readonly<{ path: string; sha256: string }>;
  anchor: Readonly<{ source: string; script: string; sha256: string; ready: string; release: string; consumer?: Consumer }>;
  foreground: Readonly<{ executable: string; sha256: string; args: readonly string[] }>;
  environment: Readonly<Record<string, string>>;
}>;
function overlaps(a: string, b: string) {
  const within = (x: string, y: string) => { const r = relative(x, y); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  return within(a, b) || within(b, a);
}
export function prepareOwnedRexPlan(o: Options): OwnedRexPlan {
  if (!o || typeof o.runId !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(o.runId)) throw new Error("Invalid run identity");
  const hasConsumer = Object.hasOwn(o, "anchorConsumer");
  if (!hasConsumer && "anchorConsumer" in o) throw new Error("Inherited anchor consumer option is unsupported");
  const anchorConsumer = hasConsumer ? o.anchorConsumer : undefined;
  if (hasConsumer) {
    const a = anchorConsumer;
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).sort().join() !== "lifetimeMs,version" || a.version !== 1 || !Number.isSafeInteger(a.lifetimeMs) || a.lifetimeMs < 1000 || a.lifetimeMs > 120000 || !/^[A-Za-z0-9_-]+$/.test(o.runId)) throw new Error("Invalid anchor consumer option or run identity");
  }
  if (typeof o.contextRoot !== "string" || !isAbsolute(o.contextRoot) || !/^[A-Za-z0-9/._-]+$/.test(o.contextRoot)) throw new Error("Invalid context root path");
  const parent = dirname(o.contextRoot);
  let validation = "validate context parent";
  try {
    const ps = statSync(parent);
    if (realpathSync(parent) !== parent || !ps.isDirectory() || (ps.mode & 0o077) || (process.getuid && ps.uid !== process.getuid()) || join(parent, basename(o.contextRoot)) !== o.contextRoot) throw new Error("Context parent must be canonical, owned and private");
    validation = "validate profile";
    if (typeof o.profile !== "string" || !isAbsolute(o.profile) || /[\x00-\x1f\x7f]/.test(o.profile) || realpathSync(o.profile) !== o.profile || !statSync(o.profile).isDirectory()) throw new Error("Profile must be an existing canonical directory");
  } catch (cause) {
    throw new Error(`Owned Rex preparation ${validation} failed for run ${o.runId} at ${o.contextRoot}; nothing created or modified`, { cause });
  }
  if (overlaps(o.profile, o.contextRoot)) throw new Error("Profile and context root must be isolated");
  const privateBin = join(o.contextRoot, "bin"), home = join(o.contextRoot, "home"), fixture = join(o.contextRoot, "fixture"), state = join(o.contextRoot, "state"), blockDir = join(o.contextRoot, "blocks");
  const socket = join(state, "s"), config = join(state, "init.lua"), journal = join(state, "journal.json");
  if (Buffer.byteLength(socket) > 100) throw new Error("Owned socket path is too long");
  let created = false;
  let operation = "create context";
  try {
    mkdirSync(o.contextRoot, { mode: 0o700 }); created = true;
    operation = "create journal";
    mkdirSync(state, { mode: 0o700 });
    const nonce = randomBytes(16).toString("hex");
    writeFileSync(journal, JSON.stringify({ version: 1, phase: "preparing", runId: o.runId, nonce }), { flag: "wx", mode: 0o600 });
    operation = "create private directories";
    for (const p of [privateBin, home, fixture, blockDir]) mkdirSync(p, { mode: 0o700 });
    operation = "prepare routing";
    prepareRouting({ privateBin, home, profile: o.profile, socket, nodePath: o.nodePath, nodeSha256: o.nodeSha256, clientPath: o.clientPath, clientSha256: o.clientSha256, timeoutMs: o.timeoutMs, backend: "rex" });
    const environment = Object.freeze(buildRoutingBootstrapEnvironment({ privateBin, home, profile: o.profile, backend: "rex" }));
    let consumer: Consumer | undefined;
    let consumerSourceMode: number | undefined, runnerSourceMode: number | undefined;
    if (anchorConsumer) {
      operation = "validate anchor sources";
      consumerSourceMode = sourceMode(consumerSource); runnerSourceMode = sourceMode(runnerSource);
      operation = "prepare anchor routing";
      const bin = join(o.contextRoot, "anchor-bin"); mkdirSync(bin, { mode: 0o700 });
      prepareRouting({ privateBin: bin, home, profile: o.profile, socket, nodePath: o.nodePath, nodeSha256: o.nodeSha256, clientPath: o.clientPath, clientSha256: o.clientSha256, timeoutMs: o.timeoutMs, backend: "rex", attestation: { version: 1, runId: o.runId, nonce, receiptDir: state } });
      operation = "copy anchor runner";
      const runner = join(state, "routing-runner.mjs"); copyFileSync(runnerSource, runner, constants.COPYFILE_EXCL); chmodSync(runner, 0o600);
      const runnerSha256 = digest(runner); if (runnerSha256 !== digest(runnerSource)) throw new Error("Anchor runner copy fingerprint mismatch");
      operation = "write anchor configuration";
      const anchorConfig = join(state, "anchor-config.json");
      writeFileSync(anchorConfig, JSON.stringify({ version: 1, runId: o.runId, nonce, nodePath: o.nodePath, nodeSha256: o.nodeSha256, runnerSha256, privateBin: bin, home, cwd: fixture, lifetimeMs: anchorConsumer.lifetimeMs }), { flag: "wx", mode: 0o600 });
      consumer = Object.freeze({ privateBin: bin, config: anchorConfig, configSha256: digest(anchorConfig), runnerSource, runner, runnerSha256, lifetimeMs: anchorConsumer.lifetimeMs });
    }
    operation = "copy anchor";
    const selectedSource = consumer ? consumerSource : anchorSource;
    const anchorScript = join(state, "anchor.mjs");
    copyFileSync(selectedSource, anchorScript, constants.COPYFILE_EXCL);
    chmodSync(anchorScript, 0o600);
    const anchorSha256 = digest(anchorScript);
    if (anchorSha256 !== digest(selectedSource)) throw new Error("Anchor copy fingerprint mismatch");
    operation = "write configuration";
    writeFileSync(config, "", { flag: "wx", mode: 0o600 });
    const configSha256 = digest(config);
    const args = Object.freeze(["server", "run", "--listen", `unix://${socket}`, "--state-dir", state, "--config", config, "--restore=false", "--socket-mode", "0600", "--no-fs", "--tailscale=false", "--block-dir", blockDir, "--max-sessions", "2", "--max-blocks", "8", "--max-windows", "4", "--max-panes", "8"]);
    const plan = Object.freeze({ contextRoot: o.contextRoot, runId: o.runId, nonce, privateBin, home, fixture, state, blockDir, socket, config, configSha256, journal, node: Object.freeze({ path: o.nodePath, sha256: o.nodeSha256 }), anchor: Object.freeze({ source: selectedSource, script: anchorScript, sha256: anchorSha256, ready: join(state, "anchor-ready.json"), release: join(state, "anchor-release.json"), ...(consumer ? { consumer } : {}) }), foreground: Object.freeze({ executable: o.clientPath, sha256: o.clientSha256, args }), environment });
    operation = "complete journal";
    const temporary = join(state, "journal.prepared.tmp");
    writeFileSync(temporary, JSON.stringify({ version: 1, phase: "prepared", runId: o.runId, nonce }), { flag: "wx", mode: 0o600 });
    renameSync(temporary, journal);
    prepared.set(plan, Object.freeze({ routing: digest(join(privateBin, ".routing.json")), ...(consumer ? { anchorRouting: digest(join(consumer.privateBin, ".routing.json")), consumerSourceMode, runnerSourceMode } : {}) }));
    return plan;
  } catch (cause) {
    throw new Error(`Owned Rex preparation ${operation} failed for run ${o.runId} at ${o.contextRoot}; ${created ? "retain partial context" : "retain existing context; exclusive creation failed"}`, { cause });
  }
}

type RexFailureCategory = "cancellation" | "deadline" | "ownership" | "metadata" | "client" | "persistence" | "server-exit";
class RexFault extends Error {
  readonly category: RexFailureCategory;
  constructor(category: RexFailureCategory, message: string, cause?: unknown) { super(message, { cause }); this.category = category; }
}
type RexIdentity = ReturnType<typeof decodeRexIdentity>;
type Bounds = { timeoutMs: number; signal?: AbortSignal };
function timeout(options: Bounds) {
  if (!options || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 400 || options.timeoutMs > 60000) throw new Error("Owned Rex timeout must be 400–60000ms, including client exit allowance");
  return options.timeoutMs;
}
function missing(path: string) {
  try { lstatSync(path); } catch (e: any) { if (e?.code === "ENOENT") return; throw e; }
  throw new Error("Owned Rex control artifact already exists; retain context");
}
function validatePlan(p: OwnedRexPlan) {
  const provenance = p && prepared.get(p);
  if (!provenance || digest(join(p.privateBin, ".routing.json")) !== provenance.routing) throw new Error("Owned Rex prepared plan provenance or routing fingerprint mismatch");
  if (!p || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(p.runId) || !/^[a-f0-9]{32}$/.test(p.nonce) || !isAbsolute(p.contextRoot) || !/^[A-Za-z0-9/._-]+$/.test(p.contextRoot)) throw new Error("Invalid owned Rex plan identity");
  for (const path of [p.contextRoot, p.privateBin, p.home, p.fixture, p.state, p.blockDir]) {
    const st = lstatSync(path);
    if (realpathSync(path) !== path || !st.isDirectory() || (st.mode & 0o7777) !== 0o700 || (process.getuid && st.uid !== process.getuid())) throw new Error("Owned Rex directory mismatch");
  }
  if (p.privateBin !== join(p.contextRoot, "bin") || p.home !== join(p.contextRoot, "home") || p.fixture !== join(p.contextRoot, "fixture") || p.state !== join(p.contextRoot, "state") || p.blockDir !== join(p.contextRoot, "blocks") || p.socket !== join(p.state, "s") || p.config !== join(p.state, "init.lua") || p.journal !== join(p.state, "journal.json") || p.anchor.source !== (p.anchor.consumer ? consumerSource : anchorSource) || p.anchor.script !== join(p.state, "anchor.mjs") || p.anchor.ready !== join(p.state, "anchor-ready.json") || p.anchor.release !== join(p.state, "anchor-release.json") || Buffer.byteLength(p.socket) > 100) throw new Error("Owned Rex plan paths mismatch");
  const args = ["server", "run", "--listen", `unix://${p.socket}`, "--state-dir", p.state, "--config", p.config, "--restore=false", "--socket-mode", "0600", "--no-fs", "--tailscale=false", "--block-dir", p.blockDir, "--max-sessions", "2", "--max-blocks", "8", "--max-windows", "4", "--max-panes", "8"];
  if (JSON.stringify(p.foreground.args) !== JSON.stringify(args)) throw new Error("Owned Rex foreground arguments mismatch");
  for (const [path, hash] of [[p.config, p.configSha256], [p.anchor.script, p.anchor.sha256]]) {
    const st = lstatSync(path); if (!st.isFile() || (st.mode & 0o7777) !== 0o600 || (process.getuid && st.uid !== process.getuid()) || digest(path) !== hash) throw new Error("Owned Rex file fingerprint or ownership mismatch");
  }
  if (digest(p.anchor.source) !== p.anchor.sha256 || overlaps(p.contextRoot, p.environment.PI_CODING_AGENT_DIR)) throw new Error("Owned Rex anchor or profile mismatch");
  if (p.anchor.consumer) {
    const c = p.anchor.consumer;
    const dir = lstatSync(c.privateBin);
    if (c.privateBin !== join(p.contextRoot, "anchor-bin") || realpathSync(c.privateBin) !== c.privateBin || !dir.isDirectory() || (dir.mode & 0o7777) !== 0o700 || (process.getuid && dir.uid !== process.getuid()) || c.config !== join(p.state, "anchor-config.json") || c.runner !== join(p.state, "routing-runner.mjs") || c.runnerSource !== runnerSource || !Number.isSafeInteger(c.lifetimeMs) || c.lifetimeMs < 1000 || c.lifetimeMs > 120000 || !/^[A-Za-z0-9_-]+$/.test(p.runId)) throw new Error("Owned Rex anchor consumer paths or descriptor mismatch");
    for (const [path, hash] of [[c.config, c.configSha256], [c.runner, c.runnerSha256]]) {
      const st = lstatSync(path); if (!st.isFile() || (st.mode & 0o7777) !== 0o600 || (process.getuid && st.uid !== process.getuid()) || digest(path) !== hash) throw new Error("Owned Rex consumer file fingerprint or ownership mismatch");
    }
    if (sourceMode(p.anchor.source) !== provenance.consumerSourceMode || sourceMode(c.runnerSource) !== provenance.runnerSourceMode || digest(c.runnerSource) !== c.runnerSha256 || digest(join(c.privateBin, ".routing.json")) !== provenance.anchorRouting) throw new Error("Owned Rex consumer source, runner or routing fingerprint mismatch");
    const expected = { version: 1, runId: p.runId, nonce: p.nonce, nodePath: p.node.path, nodeSha256: p.node.sha256, runnerSha256: c.runnerSha256, privateBin: c.privateBin, home: p.home, cwd: p.fixture, lifetimeMs: c.lifetimeMs };
    if (readFileSync(c.config, "utf8") !== JSON.stringify(expected)) throw new Error("Owned Rex consumer configuration mismatch");
    buildRoutingBootstrapEnvironment({ home: p.home, privateBin: c.privateBin, profile: p.environment.PI_CODING_AGENT_DIR, backend: "rex" });
    const saved = JSON.parse(readFileSync(join(c.privateBin, ".routing.json"), "utf8"));
    const r = JSON.parse(Buffer.from(saved.config, "base64").toString());
    if (JSON.stringify(r.attestation) !== JSON.stringify({ version: 1, runId: p.runId, nonce: p.nonce, receiptDir: p.state }) || r.socket !== p.socket || r.nodePath !== p.node.path || r.nodeSha256 !== p.node.sha256 || r.clientPath !== p.foreground.executable || r.clientSha256 !== p.foreground.sha256) throw new Error("Owned Rex consumer routing mismatch");
  } else if (provenance.anchorRouting !== undefined) throw new Error("Owned Rex consumer provenance mismatch");
  for (const exe of [p.node, { path: p.foreground.executable, sha256: p.foreground.sha256 }]) {
    if (realpathSync(exe.path) !== exe.path || !statSync(exe.path).isFile() || !/^[a-f0-9]{64}$/.test(exe.sha256) || digest(exe.path) !== exe.sha256) throw new Error("Owned Rex executable mismatch");
    accessSync(exe.path, constants.X_OK);
  }
  const env = buildRoutingBootstrapEnvironment({ home: p.home, privateBin: p.privateBin, profile: p.environment.PI_CODING_AGENT_DIR, backend: "rex" });
  if (JSON.stringify(env) !== JSON.stringify(p.environment)) throw new Error("Owned Rex environment mismatch");
  const manifest = JSON.parse(readFileSync(join(p.privateBin, ".routing.json"), "utf8"));
  const routing = JSON.parse(Buffer.from(manifest.config, "base64").toString());
  if (routing.backend !== "rex" || routing.socket !== p.socket || routing.nodePath !== p.node.path || routing.nodeSha256 !== p.node.sha256 || routing.clientPath !== p.foreground.executable || routing.clientSha256 !== p.foreground.sha256 || !Number.isSafeInteger(routing.timeoutMs) || routing.timeoutMs < 1 || routing.timeoutMs > 60000) throw new Error("Owned Rex routing mismatch");
  return { env, clientTimeout: routing.timeoutMs };
}

/** Validate same-process preparation without starting or controlling a server. */
export function verifyOwnedRexPlan(plan: OwnedRexPlan): void {
  try { validatePlan(plan); } catch (cause) { throw new Error(`Owned Rex plan verification failed (run ${plan?.runId}, context ${plan?.contextRoot}); retain context`, { cause }); }
}

/** Build a session.create argument from a verified opt-in plan; this does not execute it. */
export function buildOwnedRexAnchorSessionRequest(plan: OwnedRexPlan) {
  verifyOwnedRexPlan(plan);
  const consumer = plan.anchor.consumer;
  if (!consumer) throw new Error("Owned Rex anchor consumer requires opt-in during preparation; legacy plans are unsupported");
  const options = Object.freeze({
    shell: "none" as const,
    command: Object.freeze(["node", plan.anchor.script, consumer.config]),
    cwd: plan.fixture,
    path_prepend: Object.freeze([consumer.privateBin]),
    exit: Object.freeze({ on_completion: false }),
  });
  const block = Object.freeze({ flavor: "com.superlogical.terminal.shell" as const, options });
  const layout = Object.freeze({ block });
  const window = Object.freeze({ window_label: plan.runId, layout });
  return Object.freeze({ label: plan.runId, initial_windows: Object.freeze([window]) });
}

/** Starts only the foreground server; no session, driver environment, or shutdown authority. */
export async function startOwnedRexServer(plan: OwnedRexPlan, options: Bounds) {
  try { return await startRex(plan, options); }
  catch (cause) { throw new Error(`Owned Rex start failed (run ${plan?.runId}, context ${plan?.contextRoot}); retain context`, { cause }); }
}
async function startRex(plan: OwnedRexPlan, options: Bounds) {
  const ms = timeout(options), startDeadline = Date.now() + ms;
  if (options.signal?.aborted) throw new RexFault("cancellation", "Start cancelled before claim");
  const { env, clientTimeout } = validatePlan(plan);
  const journal = openOwnedClaimJournal({
    journal: plan.journal, state: plan.state, nonce: plan.nonce,
    fileMismatch: () => new Error("Owned Rex journal or claim file mismatch"),
    validateInitial: saved => { if (saved !== JSON.stringify({ version: 1, phase: "prepared", runId: plan.runId, nonce: plan.nonce })) throw new Error("Owned Rex journal identity or phase mismatch"); },
    claimFailure: cause => new Error("Owned Rex start claim failed; retain context", { cause }),
    claimMismatch: () => new Error("Owned Rex claim identity mismatch"),
    journalFailure: cause => new RexFault("persistence", "Owned Rex journal identity mismatch", cause),
  });
  missing(plan.socket); missing(plan.anchor.ready); missing(plan.anchor.release);
  if (plan.anchor.consumer) for (const name of ["node-producer.json", "node-producer.tmp", "anchor-ready.tmp"]) missing(join(plan.state, name));
  journal.claim();
  let phase: "starting" | "server-ready" | "closing" | "closed" | "unknown" = "starting";
  let dispatched = false;
  let exitWaiter: (() => void) | undefined;
  let operation = "start", failure: unknown, serverPid: number | undefined, identity: RexIdentity | undefined;
  let serverExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let failureInfo: { category: RexFailureCategory; operation: string } | undefined;
  let clientRoot: "not-started" | "exited" | "unknown" | undefined;
  let creation: { version: 1; phase: "intent" } | { version: 1; phase: "receipt"; receipt: Readonly<RexAnchor> } | undefined;
  let creationAttempted = false;
  const stopClient = new AbortController();
  const persist = () => {
    try { journal.persist(() => JSON.stringify({ version: 1, phase, runId: plan.runId, nonce: plan.nonce, ...(serverPid ? { serverPid } : {}), ...(identity ? { identity } : {}), ...(serverExit ? { serverExit } : {}), ...(clientRoot ? { clientRoot } : {}), ...(failureInfo ? { failure: failureInfo } : {}), ...(creation ? { creation } : {}) })); }
    catch (cause) { throw new RexFault("persistence", "Owned Rex journal persistence failed", cause); }
  };
  const unknown = (cause: unknown) => {
    if (phase === "unknown") return;
    phase = "unknown"; failure = cause;
    failureInfo = { category: cause instanceof RexFault ? cause.category : "ownership", operation };
    stopClient.abort();
    try { persist(); } catch (error) { failure = new AggregateError([cause, error], "Owned Rex unknown persistence failed"); }
  };
  try { persist(); } catch (cause) { unknown(cause); throw failure; }
  if (options.signal?.aborted || Date.now() >= startDeadline) {
    unknown(new RexFault(options.signal?.aborted ? "cancellation" : "deadline", "Owned Rex start ended before spawn")); throw failure;
  }
  let child;
  try { child = spawn(plan.foreground.executable, [...plan.foreground.args], { env, stdio: "ignore" }); }
  catch (cause) { unknown(new RexFault("server-exit", "Foreground spawn failed", cause)); throw failure; }
  serverPid = child.pid;
  child.on("error", cause => { if (!serverExit) unknown(new RexFault("server-exit", "Foreground spawn failed", cause)); });
  child.on("exit", (code, signal) => {
    // The first actual root exit is terminal evidence; duplicate events must not
    // overwrite it or reverse a completed/unknown outcome.
    if (serverExit) return;
    serverExit = { code, signal };
    if (phase === "closing" && dispatched) { exitWaiter?.(); }
    else if (phase !== "unknown") unknown(new RexFault("server-exit", "Foreground server exited unexpectedly"));
    else { try { persist(); } catch (cause) { failure = new AggregateError([failure, cause], "Owned Rex exit persistence failed"); } }
  });
  child.unref();
  try { persist(); } catch (cause) { unknown(cause); throw failure; }
  const check = () => { if (phase === "unknown") throw new Error("Owned Rex outcome unknown; retain context", { cause: failure }); };
  const socket = () => {
    const s = lstatSync(plan.socket);
    if (!s.isSocket() || (s.mode & 0o7777) !== 0o600 || (process.getuid && s.uid !== process.getuid())) throw new RexFault("ownership", "Owned Rex socket ownership mismatch");
    return { dev: s.dev, ino: s.ino };
  };
  let socketId: { dev: number; ino: number };
  const verify = () => {
    check(); journal.checkClaim(); journal.checkJournal(); validatePlan(plan);
    const current = socket();
    if (!socketId || current.dev !== socketId.dev || current.ino !== socketId.ino) throw new RexFault("ownership", "Owned Rex socket replaced");
  };
  const request = async (until: number, signal?: AbortSignal, redactCauses = false): Promise<unknown> => {
    clientRoot = "unknown";
    try {
      const result = await requestRexIdentity({ executable: plan.foreground.executable, endpoint: `unix://${plan.socket}`, env, clientTimeout, until, signal, stopSignal: stopClient.signal, redactCauses });
      clientRoot = result.root;
      return result.data;
    } catch (cause) {
      if (cause instanceof RexClientFault) { clientRoot = cause.root; throw new RexFault(cause.category, cause.message, cause); }
      throw cause;
    }
  };
  const readIdentity = async (until: number, signal?: AbortSignal, redactCauses = false) => {
    verify();
    const data: any = await request(until, signal, redactCauses);
    verify();
    if (Date.now() >= until) throw new RexFault("deadline", "Owned Rex identity verification deadline exceeded");
    if (!serverPid) throw new RexFault("server-exit", "Foreground PID unavailable");
    try { return Object.freeze(decodeRexIdentity(data, identity ?? { endpoint: `unix://${plan.socket}`, pid: serverPid, instance_id: data?.instance_id, host_id: data?.host_id })); }
    catch (cause) { throw new RexFault("metadata", "Selected Rex identity invalid", cause); }
  };
  let busy = false;
  function run(op: "start" | "inspect", options: Bounds, initialDeadline?: number): Promise<RexIdentity>;
  function run(op: "create", options: Bounds): Promise<Readonly<RexAnchor>>;
  async function run(op: "start" | "inspect" | "create", options: Bounds, initialDeadline?: number): Promise<RexIdentity | Readonly<RexAnchor>> {
    const budget = timeout(options), until = initialDeadline ?? Date.now() + budget;
    if (busy) throw new Error("Owned Rex operation already in progress");
    check(); if (phase === "closed") throw new Error("Owned Rex server is already closed");
    if (op === "create" && !plan.anchor.consumer) throw new Error("Owned Rex anchor consumer requires opt-in during preparation; legacy plans are unsupported");
    if (op === "create" && creationAttempted) throw new Error("Owned Rex anchor creation already attempted; retain context");
    if (op === "create") creationAttempted = true;
    busy = true; operation = op;
    try {
      if (options.signal?.aborted) throw new RexFault("cancellation", "Owned Rex operation cancelled");
      if (op === "start") {
        while (true) {
          check(); if (options.signal?.aborted) throw new RexFault("cancellation", "Owned Rex start cancelled");
          try { socketId = socket(); break; } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
          if (Date.now() >= until - 250) throw new RexFault("deadline", "Owned Rex socket deadline exceeded");
          await new Promise(resolve => setTimeout(resolve, Math.min(10, Math.max(1, until - 250 - Date.now()))));
        }
      }
      const selected = await readIdentity(until, options.signal, op === "create");
      check();
      if (op === "create") {
        const bound = () => {
          check();
          if (options.signal?.aborted) throw new RexFault("cancellation", "Owned Rex creation cancelled");
          if (Date.now() >= until) throw new RexFault("deadline", "Owned Rex creation deadline exceeded");
        };
        bound(); verify(); const payload = buildOwnedRexAnchorSessionRequest(plan); bound(); verify();
        creation = { version: 1, phase: "intent" }; persist(); bound(); verify(); bound();
        clientRoot = "unknown";
        let data: unknown;
        try {
          const result = await requestRexAnchorCreate({ executable: plan.foreground.executable, endpoint: `unix://${plan.socket}`, env, clientTimeout, until, signal: options.signal, stopSignal: stopClient.signal }, payload);
          clientRoot = result.root; data = result.data;
        } catch (cause) {
          if (cause instanceof RexClientFault) { clientRoot = cause.root; throw new RexFault(cause.category, cause.message, cause); }
          throw cause;
        }
        bound();
        let anchor: Readonly<RexAnchor>;
        try { anchor = Object.freeze(decodeRexReceipt(data)); }
        catch (cause) { throw new RexFault("metadata", "Invalid Rex anchor creation receipt", cause); }
        await readIdentity(until, options.signal, true); bound(); verify(); bound();
        creation = { version: 1, phase: "receipt", receipt: anchor }; persist(); bound();
        return anchor;
      }
      if (Date.now() >= until) throw new RexFault("deadline", "Owned Rex operation deadline exceeded before persistence");
      identity = selected; phase = "server-ready"; persist();
      if (Date.now() >= until) throw new RexFault("deadline", "Owned Rex operation deadline exceeded during persistence");
      return selected;
    } catch (cause) {
      const wasUnknown = phase === "unknown";
      unknown(cause);
      if (wasUnknown && clientRoot) {
        failure = new AggregateError([failure, cause], "Owned Rex server and client failures");
        try { persist(); } catch (error) { failure = new AggregateError([failure, error], "Owned Rex client-state persistence failed"); }
      }
      throw new Error(`Owned Rex ${op} failed (run ${plan.runId}, context ${plan.contextRoot}); retain context`, { cause: failure });
    }
    finally { busy = false; }
  }
  const selected = await run("start", { timeoutMs: ms, signal: options.signal }, startDeadline);
  let receipt: Readonly<{ serverExit: Readonly<{ code: number; signal: null }>; cached: true }> | undefined;
  const close = async (o: Bounds) => {
    const until = Date.now() + timeout(o);
    if (busy) throw new Error("Owned Rex operation already in progress");
    if (receipt) return receipt;
    check(); busy = true; operation = "close";
    const bound = () => {
      check();
      if (o.signal?.aborted) throw new RexFault("cancellation", "Owned Rex close cancelled");
      if (Date.now() >= until) throw new RexFault("deadline", "Owned Rex close deadline exceeded");
    };
    try {
      bound(); await readIdentity(until, o.signal); bound(); verify(); bound();
      phase = "closing"; persist(); bound(); verify(); bound();
      dispatched = true; clientRoot = "unknown";
      try {
        const result = await requestRexIdleStop({ executable: plan.foreground.executable, endpoint: `unix://${plan.socket}`, env, clientTimeout, until, signal: o.signal, stopSignal: stopClient.signal });
        clientRoot = result.root;
      } catch (cause) {
        if (cause instanceof RexClientFault) { clientRoot = cause.root; throw new RexFault(cause.category, cause.message, cause); }
        throw cause;
      }
      bound();
      if (!serverExit) await new Promise<void>((resolve, reject) => {
        const done = (error?: Error) => { clearTimeout(timer); o.signal?.removeEventListener("abort", abort); exitWaiter = undefined; error ? reject(error) : resolve(); };
        const abort = () => done(new RexFault("cancellation", "Owned Rex close cancelled while waiting for exit"));
        const timer = setTimeout(() => done(new RexFault("deadline", "Owned Rex server exit deadline exceeded")), Math.max(0, until - Date.now()));
        exitWaiter = () => done();
        o.signal?.addEventListener("abort", abort, { once: true });
        if (o.signal?.aborted) abort(); else if (serverExit) done();
      });
      bound();
      if (!serverExit || serverExit.code !== 0 || serverExit.signal !== null) throw new RexFault("server-exit", "Foreground server did not exit successfully");
      journal.checkClaim(); journal.checkJournal(); validatePlan(plan); bound();
      phase = "closed"; persist(); bound();
      receipt = Object.freeze({ serverExit: Object.freeze({ code: 0, signal: null }), cached: true });
      return receipt;
    } catch (cause) {
      const wasUnknown = phase === "unknown";
      unknown(cause);
      if (wasUnknown) {
        failure = new AggregateError([failure, cause], "Owned Rex server and close failures");
        try { persist(); } catch (error) { failure = new AggregateError([failure, error], "Owned Rex close-state persistence failed"); }
      }
      throw new Error(`Owned Rex close failed (run ${plan.runId}, context ${plan.contextRoot}); retain context`, { cause: failure });
    } finally { busy = false; }
  };
  return Object.freeze({ identity: selected, inspect: (o: Bounds) => run("inspect", o), createAnchorSession: (o: Bounds) => run("create", o), close });
}
