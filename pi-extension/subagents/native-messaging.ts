import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, linkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const LIMIT = 128;
const MAX_MESSAGE = 16 * 1024;
const MAX_RECORD = 40 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Identity = { version: 1; sessionFile: string; attempt: string; incarnation: string };
type Envelope = Identity & { id: string; message: string };
export class NativeQuestionPendingError extends Error {}

function identity(sessionFile: string, attempt: string) {
  if (!isAbsolute(sessionFile) || resolve(sessionFile) !== sessionFile || !attempt || attempt.length > 200 || /[\x00-\x1f]/.test(attempt)) throw new Error("Invalid native messaging identity");
  const parent = dirname(sessionFile);
  const st = lstatSync(parent);
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(parent) !== parent || (st.mode & 0o022) !== 0 || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw new Error("Unsafe native messaging session directory");
  try {
    const file = lstatSync(sessionFile);
    if (!file.isFile() || file.isSymbolicLink() || (typeof process.getuid === "function" && file.uid !== process.getuid())) throw new Error("Unsafe native messaging session file");
  } catch (e: any) { if (e.code !== "ENOENT") throw e; }
  return { sessionFile, attempt };
}
function directory(path: string) {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0 || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw new Error("Unsafe native messaging directory");
}
function syncDir(path: string) {
  const fd = openSync(path, constants.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); }
}
function ensureDir(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (e: any) { if (e.code !== "EEXIST") throw e; }
  directory(path);
  syncDir(dirname(path));
}
function present(path: string) {
  try { lstatSync(path); return true; } catch (e: any) { if (e.code === "ENOENT") return false; throw e; }
}
function readRecord(path: string): any {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || (typeof process.getuid === "function" && st.uid !== process.getuid()) || st.size > MAX_RECORD) throw new Error("Unsafe native messaging record");
    const text = readFileSync(fd, "utf8");
    try { return JSON.parse(text); } catch { throw new Error("Malformed native messaging JSON record"); }
  } finally { closeSync(fd); }
}
function encodedRecord(value: unknown) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_RECORD) throw new Error("Encoded native messaging record exceeds size limit");
  return text;
}
function publish(path: string, value: unknown, replace = false) {
  const text = encodedRecord(value);
  const temp = join(dirname(path), `.tmp-${randomUUID()}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    if (replace) renameSync(temp, path);
    else { linkSync(temp, path); unlinkSync(temp); }
    const dir = openSync(dirname(path), constants.O_RDONLY); try { fsyncSync(dir); } finally { closeSync(dir); }
  } catch (e) { try { unlinkSync(temp); } catch {} throw e; }
}
function validIdentity(value: any, expected: { sessionFile: string; attempt: string }): value is Identity {
  return value && value.version === 1 && value.sessionFile === expected.sessionFile && value.attempt === expected.attempt && typeof value.incarnation === "string" && UUID.test(value.incarnation);
}
function validEnvelope(value: any, expected: Identity): value is Envelope {
  return validIdentity(value, expected) && value.incarnation === expected.incarnation && typeof value.id === "string" && UUID.test(value.id) && typeof value.message === "string" && Buffer.byteLength(value.message) <= MAX_MESSAGE && value.message.length > 0;
}
function rootPath(sessionFile: string) { return `${sessionFile}.native-messaging`; }
function payload(e: Envelope) { return `[native-message ${e.id}]\n${e.message}`; }
function same(a: Envelope, b: any) { return validEnvelope(b, a) && a.id === b.id && a.message === b.message; }

export function startNativeReceiver(options: { sessionFile: string; attempt: string; send: (text: string) => void; onError: (error: Error) => void; intervalMs?: number }) {
  const target = identity(options.sessionFile, options.attempt);
  const root = rootPath(target.sessionFile);
  ensureDir(root);
  try {
    const old = readRecord(join(root, "current.json"));
    if (typeof old?.attempt !== "string" || !validIdentity(old, { sessionFile: target.sessionFile, attempt: old.attempt })) throw new Error("Malformed native receiver manifest");
  } catch (e: any) { if (e.code !== "ENOENT") throw e; }
  const current: Identity = { version: 1, ...target, incarnation: randomUUID() };
  const store = join(root, current.incarnation);
  mkdirSync(store, { mode: 0o700 }); directory(store); syncDir(root);
  publish(join(root, "current.json"), current, true);
  const pending = new Map<string, { envelope: Envelope; path: string }>();
  let stopped = false, scanning = false;
  async function scan() {
    if (stopped || scanning) return;
    scanning = true;
    try {
      directory(root); directory(store);
      const manifest = readRecord(join(root, "current.json"));
      if (!validIdentity(manifest, current) || manifest.incarnation !== current.incarnation) throw new Error("Native receiver incarnation superseded");
      // Validate every existing claim before dispatching any slot. A missing or
      // inconsistent identity intent is uncertain state, not permission to replay.
      const slots: { path: string; envelope: Envelope; claimed: boolean }[] = [];
      for (let i = 0; i < LIMIT && !stopped; i++) {
        const path = join(store, String(i));
        if (!present(path)) continue;
        directory(path);
        const claimed = present(join(path, "claim.json"));
        const hasReceipt = present(join(path, "receipt.json"));
        if (!present(join(path, "envelope.json"))) {
          if (claimed) throw new Error("Malformed or mismatched native claim: envelope missing");
          if (hasReceipt) throw new Error("Malformed or mismatched native receipt: envelope missing");
          continue;
        }
        const envelope = readRecord(join(path, "envelope.json"));
        if (!validEnvelope(envelope, current)) throw new Error("Malformed or mismatched native envelope");
        if (hasReceipt && !claimed) throw new Error("Malformed or mismatched native receipt: claim missing");
        if (claimed) {
          const claim = readRecord(join(path, "claim.json"));
          if (!same(envelope, claim) || claim.state !== "dispatching") throw new Error("Malformed or mismatched native claim");
          const intent = readRecord(join(store, `id-${envelope.id}.json`));
          if (!same(envelope, intent) || intent.state !== "dispatching") throw new Error("Conflicting native message identity");
        }
        slots.push({ path, envelope, claimed });
      }
      for (const { path, envelope, claimed } of slots) {
        if (stopped) break;
        if (claimed) continue;
        // Identity-level intent is exclusive across numbered slots and durable
        // before dispatch. Existing intent is never replayed, even after a crash.
        const intentPath = join(store, `id-${envelope.id}.json`);
        try { publish(intentPath, { ...envelope, state: "dispatching" }); }
        catch (e: any) {
          if (e.code !== "EEXIST") throw e;
          const intent = readRecord(intentPath);
          if (!same(envelope, intent) || intent.state !== "dispatching") throw new Error("Conflicting native message identity");
          continue;
        }
        try { publish(join(path, "claim.json"), { ...envelope, state: "dispatching" }); }
        catch (e: any) { if (e.code === "EEXIST") continue; throw e; }
        pending.set(envelope.id, { envelope, path });
        try { options.send(payload(envelope)); }
        catch (e) {
          pending.delete(envelope.id);
          publish(join(path, "receipt.json"), { ...envelope, status: "failed", reason: e instanceof NativeQuestionPendingError ? "question-pending" : "sdk-error" });
          options.onError(new Error("Native SDK invocation failed", { cause: e }));
        }
      }
    } finally { scanning = false; }
  }
  async function observe(message: any) {
    if (stopped || message?.role !== "user" || !Array.isArray(message.content) || message.content.length !== 1 || message.content[0]?.type !== "text" || typeof message.content[0].text !== "string") return;
    for (const [id, item] of pending) {
      if (message.content[0].text !== payload(item.envelope)) continue;
      directory(root); directory(store); directory(item.path);
      publish(join(item.path, "receipt.json"), { ...item.envelope, status: "runtime-observed" });
      pending.delete(id);
    }
  }
  const timer = setInterval(() => { scan().catch((e) => { stopped = true; clearInterval(timer); options.onError(new Error("Native receiver scan failed; pending delivery is uncertain", { cause: e })); }); }, options.intervalMs ?? 100);
  timer.unref?.();
  return { scan, observe, stop() { stopped = true; clearInterval(timer); pending.clear(); } };
}

export async function sendNativeMessage(options: { sessionFile: string; attempt: string; message: string; signal?: AbortSignal; timeoutMs?: number }) {
  const target = identity(options.sessionFile, options.attempt);
  if (typeof options.message !== "string" || !options.message.trim() || Buffer.byteLength(options.message) > MAX_MESSAGE) throw new Error("Native message must be nonempty and at most 16 KiB");
  if (options.signal?.aborted) throw new Error("Native message cancelled before publication");
  const root = rootPath(target.sessionFile);
  directory(root);
  const manifest = readRecord(join(root, "current.json"));
  if (!validIdentity(manifest, target)) throw new Error("Native receiver identity mismatch or unsupported protocol");
  const store = join(root, manifest.incarnation); directory(store);
  const envelope: Envelope = { ...manifest, id: randomUUID(), message: options.message };
  // Validate every record shape before creating a visible slot.
  for (const record of [envelope, { ...envelope, state: "dispatching" }, { ...envelope, status: "runtime-observed" }, { ...envelope, status: "failed", reason: "question-pending" }, { ...envelope, status: "failed", reason: "sdk-error" }]) encodedRecord(record);
  let path: string | undefined;
  for (let i = 0; i < LIMIT; i++) {
    const candidate = join(store, String(i));
    try { mkdirSync(candidate, { mode: 0o700 }); path = candidate; break; }
    catch (e: any) { if (e.code !== "EEXIST") throw e; }
  }
  if (!path) throw new Error("Native messaging capacity exhausted; retained records require inspection");
  directory(path);
  try { syncDir(store); publish(join(path, "envelope.json"), envelope); }
  catch (e) { throw new Error(`Native message ${envelope.id} publication failed; delivery uncertain, inspect before any retry`, { cause: e }); }
  const deadline = Date.now() + (options.timeoutMs ?? 2000);
  for (;;) {
    if (options.signal?.aborted) throw new Error(`Native message ${envelope.id} cancelled after publication; delivery uncertain and not revoked`);
    let receipt: any;
    try {
      directory(root); directory(store); directory(path);
      receipt = readRecord(join(path, "receipt.json"));
      if (!same(envelope, receipt) || !["runtime-observed", "failed"].includes(receipt.status)) throw new Error("Malformed or mismatched native receipt");
    } catch (e: any) { if (e.code !== "ENOENT") throw new Error(`Native message ${envelope.id} receipt error; delivery uncertain`, { cause: e }); }
    if (receipt) {
      if (receipt.status !== "runtime-observed") {
        if (receipt.reason === "question-pending") throw new Error(`Native message ${envelope.id} refused: question pending; use the existing reply route`);
        throw new Error(`Native message ${envelope.id} SDK dispatch failed; delivery may be uncertain`);
      }
      return { status: "runtime-observed" as const, id: envelope.id, attempt: envelope.attempt, incarnation: envelope.incarnation };
    }
    if (Date.now() >= deadline) throw new Error(`Native message ${envelope.id} timed out; delivery uncertain and not revoked`);
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, Math.min(25, Math.max(1, deadline - Date.now())));
      options.signal?.addEventListener("abort", done, { once: true });
      if (options.signal?.aborted) done();
    });
  }
}
