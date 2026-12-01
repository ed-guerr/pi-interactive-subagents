/** Private test-only client routing; no server creation or ownership attestation. */
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const runner = join(dirname(fileURLToPath(import.meta.url)), "routing-runner.mjs");
type Backend = "rex" | "tmux";
type Anchors = Record<string, string>;
type BootstrapOptions = { home: string; privateBin: string; profile: string; backend: Backend };
type EnvOptions = BootstrapOptions & { anchors: Anchors };
export type RoutingAttestation = { version: 1; runId: string; nonce: string; receiptDir: string };
type Options = { privateBin: string; home: string; profile: string; socket: string; nodePath: string; nodeSha256: string; clientPath: string; clientSha256: string; timeoutMs: number; backend: Backend; attestation?: RoutingAttestation };
function validateAttestation(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid attestation descriptor");
  const a = value as RoutingAttestation;
  if (Object.keys(a).sort().join() !== "nonce,receiptDir,runId,version" || a.version !== 1 || typeof a.runId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(a.runId) || typeof a.nonce !== "string" || !/^[a-f0-9]{32}$/.test(a.nonce)) throw new Error("Invalid or unsupported attestation descriptor");
  directory(a.receiptDir, "attestation receipt directory");
  if ((lstatSync(a.receiptDir).mode & 0o7777) !== 0o700) throw new Error("Attestation receipt directory must have mode 0700");
}
const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
function absolute(p: string, label: string) { if (typeof p !== "string" || !isAbsolute(p) || /[\x00-\x1f\x7f]/.test(p)) throw new Error(`Invalid ${label}: absolute path required`); }
function directory(p: string, label: string, privateMode = true) {
  absolute(p, label); const real = realpathSync(p), st = statSync(real);
  if (p !== real || !st.isDirectory() || (privateMode && ((st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())))) throw new Error(`${label} must be canonical, owner-private and owned`);
  return real;
}
function executable(p: string, expected: string, label: string) {
  absolute(p, label); const real = realpathSync(p);
  if (p !== real || !statSync(real).isFile() || !/^[a-f0-9]{64}$/.test(expected) || hash(real) !== expected) throw new Error(`${label} canonical path or fingerprint mismatch`);
  accessSync(real, constants.X_OK); return real;
}
function checkBackend(backend: Backend) { if (backend !== "rex" && backend !== "tmux") throw new Error("Invalid backend"); }
function isolated(a: string, b: string) {
  const within = (x: string, y: string) => { const r = relative(x, y); return !r || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  if (within(a, b) || within(b, a)) throw new Error("Private home, bin and profile must be isolated");
}
export function buildRoutingBootstrapEnvironment(o: BootstrapOptions): Record<string, string> {
  checkBackend(o.backend);
  if (typeof o.privateBin !== "string" || o.privateBin.includes(":")) throw new Error("privateBin must not contain a PATH separator");
  directory(o.home, "home"); directory(o.privateBin, "privateBin"); directory(o.profile, "profile", false);
  isolated(o.home, o.privateBin); isolated(o.home, o.profile); isolated(o.privateBin, o.profile);
  verifySetup(o);
  return { HOME: o.home, XDG_CONFIG_HOME: o.home, XDG_CACHE_HOME: o.home, XDG_DATA_HOME: o.home, XDG_STATE_HOME: o.home, TMPDIR: o.home, PATH: o.privateBin, PI_CODING_AGENT_DIR: o.profile };
}
export function buildRoutingEnvironment(o: EnvOptions): Record<string, string> {
  checkBackend(o.backend);
  const keys = o.backend === "rex" ? ["REX_BLOCK"] : ["TMUX", "TMUX_PANE"];
  if (!o.anchors || Object.keys(o.anchors).sort().join() !== keys.sort().join() || keys.some(k => typeof o.anchors[k] !== "string" || !o.anchors[k] || /[\x00-\x1f\x7f]/.test(o.anchors[k]))) throw new Error("Invalid backend anchors");
  const env = buildRoutingBootstrapEnvironment(o);
  for (const k of keys) env[k] = o.anchors[k];
  return env;
}
export function validateRoutingEnvironment(env: Record<string, string>): Record<string, string> {
  if (!env || typeof env !== "object" || Array.isArray(env)) throw new Error("Invalid explicit driver environment");
  const backend = Object.hasOwn(env, "REX_BLOCK") ? "rex" : "tmux";
  const anchors = backend === "rex" ? { REX_BLOCK: env.REX_BLOCK } : { TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE };
  const expected = buildRoutingEnvironment({ home: env.HOME, privateBin: env.PATH, profile: env.PI_CODING_AGENT_DIR, backend, anchors });
  if (Object.keys(env).sort().join() !== Object.keys(expected).sort().join() || Object.keys(expected).some(k => env[k] !== expected[k])) throw new Error("Invalid explicit driver environment keys or values");
  return expected;
}
const shell = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
function wrapper(node: string, config: string, mode: string) {
  return `#!/bin/sh\nexec ${shell(node)} ${shell(runner)} ${mode} ${shell(config)} "$@"\n`;
}
function verifySetup(o: BootstrapOptions) {
  try {
    const manifest = join(o.privateBin, ".routing.json");
    const checkFile = (p: string, mode: number) => {
      const st = lstatSync(p);
      if (!st.isFile() || (st.mode & 0o7777) !== mode || (process.getuid && st.uid !== process.getuid())) throw new Error("wrong owner, type or mode");
    };
    checkFile(manifest, 0o600);
    const saved = JSON.parse(readFileSync(manifest, "utf8"));
    if (!saved || saved.version !== 1 || typeof saved.config !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(saved.config)) throw new Error("invalid or unsupported metadata version");
    const config = JSON.parse(Buffer.from(saved.config, "base64").toString());
    if (!config || config.version !== 1) throw new Error("invalid or unsupported routing configuration version");
    if (Object.hasOwn(config, "attestation")) validateAttestation(config.attestation);
    if (config.privateBin !== o.privateBin || config.home !== o.home || config.profile !== o.profile || config.backend !== o.backend || config.runner !== runner || config.runnerSha256 !== hash(runner)) throw new Error("metadata mismatch");
    executable(config.nodePath, config.nodeSha256, "node"); executable(config.clientPath, config.clientSha256, "client"); executable(config.bashPath, config.bashSha256, "bash"); executable(config.shPath, config.shSha256, "sh");
    if (realpathSync("/bin/sh") !== config.shPath) throw new Error("sh executable path drift");
    for (const [name, mode] of [[o.backend, "backend"], ["node", "node"], ["bash", "bash"], ["sh", "sh"]]) {
      const p = join(o.privateBin, name); checkFile(p, 0o700);
      if (readFileSync(p, "utf8") !== wrapper(config.nodePath, saved.config, mode)) throw new Error("wrapper content drift");
    }
  } catch (cause) { throw new Error("Private routing setup missing, partial or drifted; retain artifacts", { cause }); }
}
export function prepareRouting(o: Options): { backendPath: string; nodePath: string } {
  checkBackend(o.backend); if (Object.hasOwn(o, "attestation")) validateAttestation(o.attestation);
  directory(o.privateBin, "privateBin"); directory(o.home, "home"); directory(o.profile, "profile", false);
  isolated(o.home, o.privateBin); isolated(o.home, o.profile); isolated(o.privateBin, o.profile);
  absolute(o.socket, "socket");
  const parent = directory(dirname(o.socket), "socket parent");
  if (join(parent, o.socket.split("/").pop()!) !== o.socket || !/^[A-Za-z0-9/._-]+$/.test(o.socket)) throw new Error("Invalid owned socket path");
  executable(o.nodePath, o.nodeSha256, "node"); executable(o.clientPath, o.clientSha256, "client");
  isolated(o.profile, o.socket); isolated(o.profile, o.nodePath); isolated(o.profile, o.clientPath);
  if (!Number.isSafeInteger(o.timeoutMs) || o.timeoutMs < 1 || o.timeoutMs > 60000) throw new Error("Invalid client timeout");
  const bashPath = realpathSync("/bin/bash"), bashSha256 = hash(bashPath);
  const shPath = realpathSync("/bin/sh"), shSha256 = hash(shPath);
  executable(bashPath, bashSha256, "bash"); executable(shPath, shSha256, "sh");
  const config = Buffer.from(JSON.stringify({ ...o, version: 1, runner, runnerSha256: hash(runner), bashPath, bashSha256, shPath, shSha256 })).toString("base64");
  const backendPath = join(o.privateBin, o.backend), nodePath = join(o.privateBin, "node");
  // Exclusive writes: a partial setup is retained, never repaired or overwritten.
  writeFileSync(backendPath, wrapper(o.nodePath, config, "backend"), { mode: 0o700, flag: "wx" });
  writeFileSync(nodePath, wrapper(o.nodePath, config, "node"), { mode: 0o700, flag: "wx" });
  writeFileSync(join(o.privateBin, "bash"), wrapper(o.nodePath, config, "bash"), { mode: 0o700, flag: "wx" });
  writeFileSync(join(o.privateBin, "sh"), wrapper(o.nodePath, config, "sh"), { mode: 0o700, flag: "wx" });
  writeFileSync(join(o.privateBin, ".routing.json"), JSON.stringify({ version: 1, config }), { mode: 0o600, flag: "wx" });
  return { backendPath, nodePath };
}
