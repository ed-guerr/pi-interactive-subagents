/** Inert Rex preparation. No process is started and no ownership is established. */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, constants, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRoutingBootstrapEnvironment, prepareRouting } from "./routing.ts";

const anchorSource = fileURLToPath(new URL("./owned-tmux-anchor.mjs", import.meta.url));
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
type Options = { contextRoot: string; runId: string; profile: string; nodePath: string; nodeSha256: string; clientPath: string; clientSha256: string; timeoutMs: number };
export type OwnedRexPlan = Readonly<{
  contextRoot: string; runId: string; nonce: string; privateBin: string; home: string; fixture: string; state: string; blockDir: string;
  socket: string; config: string; configSha256: string; journal: string;
  node: Readonly<{ path: string; sha256: string }>;
  anchor: Readonly<{ source: string; script: string; sha256: string; ready: string; release: string }>;
  foreground: Readonly<{ executable: string; sha256: string; args: readonly string[] }>;
  environment: Readonly<Record<string, string>>;
}>;
function overlaps(a: string, b: string) {
  const within = (x: string, y: string) => { const r = relative(x, y); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  return within(a, b) || within(b, a);
}
export function prepareOwnedRexPlan(o: Options): OwnedRexPlan {
  if (!o || typeof o.runId !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(o.runId)) throw new Error("Invalid run identity");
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
    operation = "copy anchor";
    const anchorScript = join(state, "anchor.mjs");
    copyFileSync(anchorSource, anchorScript, constants.COPYFILE_EXCL);
    chmodSync(anchorScript, 0o600);
    const anchorSha256 = digest(anchorScript);
    if (anchorSha256 !== digest(anchorSource)) throw new Error("Anchor copy fingerprint mismatch");
    operation = "write configuration";
    writeFileSync(config, "", { flag: "wx", mode: 0o600 });
    const configSha256 = digest(config);
    const args = Object.freeze(["server", "run", "--listen", `unix://${socket}`, "--state-dir", state, "--config", config, "--restore=false", "--socket-mode", "0600", "--no-fs", "--tailscale=false", "--block-dir", blockDir, "--max-sessions", "2", "--max-blocks", "8", "--max-windows", "4", "--max-panes", "8"]);
    const plan = Object.freeze({ contextRoot: o.contextRoot, runId: o.runId, nonce, privateBin, home, fixture, state, blockDir, socket, config, configSha256, journal, node: Object.freeze({ path: o.nodePath, sha256: o.nodeSha256 }), anchor: Object.freeze({ source: anchorSource, script: anchorScript, sha256: anchorSha256, ready: join(state, "anchor-ready.json"), release: join(state, "anchor-release.json") }), foreground: Object.freeze({ executable: o.clientPath, sha256: o.clientSha256, args }), environment });
    operation = "complete journal";
    const temporary = join(state, "journal.prepared.tmp");
    writeFileSync(temporary, JSON.stringify({ version: 1, phase: "prepared", runId: o.runId, nonce }), { flag: "wx", mode: 0o600 });
    renameSync(temporary, journal);
    return plan;
  } catch (cause) {
    throw new Error(`Owned Rex preparation ${operation} failed for run ${o.runId} at ${o.contextRoot}; ${created ? "retain partial context" : "retain existing context; exclusive creation failed"}`, { cause });
  }
}
