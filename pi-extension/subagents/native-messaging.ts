import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, linkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const LIMIT = 128;
const MAX_MESSAGE = 16 * 1024;
const MAX_RECORD = 40 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Identity = { version: 1 | 2 | 3; sessionFile: string; attempt: string; incarnation: string };
type Envelope = Identity & { id: string; message?: string; kind?: "reply" | "abort-request"; questionId?: string; turn?: string };
export class NativeAbortIdleError extends Error {}
type Question = Identity & { version: 2; questionId: string; name: string; agent: string; question: string; state: "pending" | "answered"; answerId?: string };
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
  if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0 || typeof constants.O_NONBLOCK !== "number" || constants.O_NONBLOCK === 0) throw new Error("Native messaging requires no-follow and nonblocking file opens");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || (typeof process.getuid === "function" && st.uid !== process.getuid()) || st.size > MAX_RECORD) throw new Error("Unsafe native messaging record");
    const bytes = Buffer.allocUnsafe(MAX_RECORD + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_RECORD) throw new Error("Unsafe native messaging record: size limit exceeded");
    try { return JSON.parse(bytes.toString("utf8", 0, length)); } catch { throw new Error("Malformed native messaging JSON record"); }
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
  return value && (value.version === 1 || value.version === 2 || value.version === 3) && value.sessionFile === expected.sessionFile && value.attempt === expected.attempt && typeof value.incarnation === "string" && UUID.test(value.incarnation);
}
const controlKeys = ["version", "sessionFile", "attempt", "incarnation", "id", "kind", "turn"];
const safeCodes = ["EACCES", "EPERM", "ENOENT", "EIO", "EROFS", "EMFILE", "ENFILE", "ELOOP"];
function controlCore(value: any, expected: Identity): boolean {
  return !!validIdentity(value, expected) && value.version === 3 && value.incarnation === expected.incarnation && typeof value.id === "string" && UUID.test(value.id) && value.kind === "abort-request" && typeof value.turn === "string" && UUID.test(value.turn);
}
function controlRole(value: any, expected: Identity, role: "envelope" | "intent" | "claim" | "receipt"): boolean {
  if (!controlCore(value, expected)) return false;
  const extras = role === "envelope" ? [] : role === "receipt" ? ["status", "reason", "code"] : ["state"];
  if (!Object.keys(value).every(k => [...controlKeys, ...extras].includes(k))) return false;
  if (role === "intent" || role === "claim") return value.state === "dispatching";
  if (role === "receipt") return value.status === "abort-invoked" ? value.reason === undefined && value.code === undefined : value.status === "failed" && ["idle-or-stale", "sdk-error", "receiver-validation"].includes(value.reason) && (value.code === undefined || (value.reason === "receiver-validation" && safeCodes.includes(value.code)));
  return true;
}
function validEnvelope(value: any, expected: Identity): value is Envelope {
  return value?.version === 3 ? controlRole(value, expected, "envelope") : validIdentity(value, expected) && value.incarnation === expected.incarnation && typeof value.id === "string" && UUID.test(value.id) && value.turn === undefined && typeof value.message === "string" && Buffer.byteLength(value.message) <= MAX_MESSAGE && value.message.length > 0 && (value.version === 1 ? value.kind === undefined && value.questionId === undefined : value.kind === "reply" && typeof value.questionId === "string" && UUID.test(value.questionId));
}
function rootPath(sessionFile: string) { return `${sessionFile}.native-messaging`; }
function payload(e: Envelope) { return `[native-message ${e.id}]\n${e.message}`; }
function same(a: Envelope, b: any) { return (a.version === 3 ? controlCore(b, a) : validEnvelope(b, a)) && a.version === b.version && a.kind === b.kind && a.questionId === b.questionId && a.turn === b.turn && a.id === b.id && a.message === b.message; }
function roleOK(envelope: Envelope, record: any, role: "intent" | "claim" | "receipt") { return envelope.version !== 3 || controlRole(record, envelope, role); }
function questionPath(store: string, id: string) { return join(store, `question-${id}.json`); }
function readQuestion(store: string, expected: Identity, id: string): Question {
  if (!UUID.test(id)) throw new Error("Invalid question ID");
  const q = readRecord(questionPath(store, id));
  if (!validIdentity(q, expected) || q.version !== 2 || q.incarnation !== expected.incarnation || q.questionId !== id || typeof q.name !== "string" || q.name.length > 200 || typeof q.agent !== "string" || q.agent.length > 200 || typeof q.question !== "string" || !q.question.trim() || Buffer.byteLength(q.question) > MAX_MESSAGE || !["pending", "answered"].includes(q.state) || (q.state === "pending" ? q.answerId !== undefined : typeof q.answerId !== "string" || !UUID.test(q.answerId))) throw new Error("Malformed or mismatched native question record");
  return q;
}
function currentQuestion(store: string, expected: Identity): Question | undefined {
  let pointer: any;
  try { pointer = readRecord(join(store, "question-current.json")); } catch (e: any) { if (e.code === "ENOENT") return undefined; throw e; }
  if (!validIdentity(pointer, expected) || pointer.version !== 2 || pointer.incarnation !== expected.incarnation || typeof pointer.questionId !== "string" || !UUID.test(pointer.questionId)) throw new Error("Malformed native question pointer");
  return readQuestion(store, expected, pointer.questionId);
}
function requirePending(store: string, expected: Identity, id: string) {
  const q = currentQuestion(store, expected);
  if (!q || q.questionId !== id || q.state !== "pending") throw new Error("Question is not the current pending question");
  return q;
}

export function startNativeReceiver(options: { sessionFile: string; attempt: string; send: (text: string, kind?: "reply") => void; abortRequest?: () => void; onAnswered?: (questionId: string) => void; onError: (error: Error) => void; intervalMs?: number; readAbortManifest?: (path: string) => unknown }) {
  const target = identity(options.sessionFile, options.attempt);
  const root = rootPath(target.sessionFile);
  ensureDir(root);
  try {
    const old = readRecord(join(root, "current.json"));
    if (typeof old?.attempt !== "string" || old.version !== 1 || !validIdentity(old, { sessionFile: target.sessionFile, attempt: old.attempt })) throw new Error("Malformed native receiver manifest");
  } catch (e: any) { if (e.code !== "ENOENT") throw e; }
  const current: Identity = { version: 1, ...target, incarnation: randomUUID() };
  const store = join(root, current.incarnation);
  mkdirSync(store, { mode: 0o700 }); directory(store); syncDir(root);
  const capabilities = ["correlated-questions-v2", ...(options.abortRequest ? ["abort-request-v1"] : [])];
  let turn: string | undefined;
  const publishManifest = () => publish(join(root, "current.json"), { ...current, capabilities, ...(turn ? { abortTurn: turn } : {}) }, true);
  publishManifest();
  const pending = new Map<string, { envelope: Envelope; path: string }>();
  let stopped = false, scanning = false;
  async function scan() {
    if (stopped || scanning) return;
    scanning = true;
    try {
      directory(root); directory(store);
      const manifest = readRecord(join(root, "current.json"));
      if (!validIdentity(manifest, current) || manifest.version !== 1 || manifest.incarnation !== current.incarnation) throw new Error("Native receiver incarnation superseded");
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
          if (!same(envelope, claim) || !roleOK(envelope, claim, "claim") || claim.state !== "dispatching") throw new Error("Malformed or mismatched native claim");
          const intent = readRecord(join(envelope.kind === "abort-request" ? root : store, `id-${envelope.id}.json`));
          if (!same(envelope, intent) || !roleOK(envelope, intent, "intent") || intent.state !== "dispatching") throw new Error("Conflicting native message identity");
          if (envelope.kind === "reply") {
            const replyIntent = readRecord(join(store, `reply-${envelope.questionId}.json`));
            if (!same(envelope, replyIntent) || replyIntent.state !== "reply-intent") throw new Error("Conflicting native question reply intent");
          }
          if (hasReceipt) {
            const receipt = readRecord(join(path, "receipt.json"));
            if (!same(envelope, receipt) || !roleOK(envelope, receipt, "receipt") || !(envelope.kind === "abort-request" ? ["abort-invoked", "failed"] : ["runtime-observed", "failed"]).includes(receipt.status)) throw new Error("Malformed or mismatched native receipt");
            if (envelope.kind === "reply" && receipt.status === "runtime-observed") {
              const q = readQuestion(store, current, envelope.questionId!);
              if (q.state !== "answered" || q.answerId !== envelope.id) throw new Error("Mismatched answered question evidence");
            }
          }
        }
        slots.push({ path, envelope, claimed });
      }
      for (const { path, envelope, claimed } of slots) {
        if (stopped) break;
        if (claimed) continue;
        const intentPath = join(envelope.kind === "abort-request" ? root : store, `id-${envelope.id}.json`);
        if (present(intentPath)) {
          const intent = readRecord(intentPath);
          if (!same(envelope, intent) || !roleOK(envelope, intent, "intent") || intent.state !== "dispatching") throw new Error("Conflicting native message identity");
          continue;
        }
        if (envelope.kind === "reply") {
          requirePending(store, current, envelope.questionId!);
          const replyIntent = readRecord(join(store, `reply-${envelope.questionId}.json`));
          if (!same(envelope, replyIntent) || replyIntent.state !== "reply-intent") throw new Error("Conflicting native question reply intent");
        }
        // Identity-level intent is exclusive across numbered slots and durable
        // before dispatch. Existing intent is never replayed, even after a crash.
        try { publish(intentPath, { ...envelope, state: "dispatching" }); }
        catch (e: any) {
          if (e.code !== "EEXIST") throw e;
          const intent = readRecord(intentPath);
          if (!same(envelope, intent) || !roleOK(envelope, intent, "intent") || intent.state !== "dispatching") throw new Error("Conflicting native message identity");
          continue;
        }
        try { publish(join(path, "claim.json"), { ...envelope, state: "dispatching" }); }
        catch (e: any) { if (e.code === "EEXIST") continue; throw e; }
        if (envelope.kind === "abort-request") {
          let latest: any;
          try {
            latest = (options.readAbortManifest ?? readRecord)(join(root, "current.json"));
            if (!validIdentity(latest, current) || latest.version !== 1 || !Array.isArray(latest.capabilities) || !latest.capabilities.every((capability: unknown) => typeof capability === "string") || !latest.capabilities.includes("abort-request-v1") || (latest.abortTurn !== undefined && (typeof latest.abortTurn !== "string" || !UUID.test(latest.abortTurn)))) throw new Error("Malformed native receiver manifest");
          } catch (e) {
            const code = (e as NodeJS.ErrnoException)?.code;
            publish(join(path, "receipt.json"), { ...envelope, status: "failed", reason: "receiver-validation", ...(typeof code === "string" && safeCodes.includes(code) ? { code } : {}) });
            options.onError(new Error("Native receiver validation failed", { cause: e }));
            continue;
          }
          if (latest.incarnation !== current.incarnation || latest.abortTurn !== turn || !options.abortRequest || !turn || envelope.turn !== turn) {
            publish(join(path, "receipt.json"), { ...envelope, status: "failed", reason: "idle-or-stale" });
            continue;
          }
          try { options.abortRequest(); }
          catch (e) {
            publish(join(path, "receipt.json"), { ...envelope, status: "failed", reason: e instanceof NativeAbortIdleError ? "idle-or-stale" : "sdk-error" });
            if (!(e instanceof NativeAbortIdleError)) options.onError(new Error("Native SDK invocation failed", { cause: e }));
            continue;
          }
          publish(join(path, "receipt.json"), { ...envelope, status: "abort-invoked" });
          continue;
        }
        pending.set(envelope.id, { envelope, path });
        try { options.send(payload(envelope), envelope.kind); }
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
      const manifest = readRecord(join(root, "current.json"));
      if (!validIdentity(manifest, current) || manifest.version !== 1 || manifest.incarnation !== current.incarnation) throw new Error("Native receiver incarnation superseded");
      if (item.envelope.kind === "reply") {
        const q = requirePending(store, current, item.envelope.questionId!);
        const intent = readRecord(join(store, `reply-${q.questionId}.json`));
        if (!same(item.envelope, intent) || intent.state !== "reply-intent") throw new Error("Conflicting native question reply intent");
        publish(questionPath(store, q.questionId), { ...q, state: "answered", answerId: item.envelope.id }, true);
        options.onAnswered?.(q.questionId);
      }
      publish(join(item.path, "receipt.json"), { ...item.envelope, status: "runtime-observed" });
      pending.delete(id);
    }
  }
  const timer = setInterval(() => { scan().catch((e) => { stopped = true; clearInterval(timer); options.onError(new Error("Native receiver scan failed; pending delivery is uncertain", { cause: e })); }); }, options.intervalMs ?? 100);
  timer.unref?.();
  function askQuestion(data: { name: string; agent: string; question: string }) {
    if (stopped) throw new Error("Native receiver unavailable; cannot ask correlated question");
    directory(root); directory(store);
    const manifest = readRecord(join(root, "current.json"));
    if (!validIdentity(manifest, current) || manifest.version !== 1 || manifest.incarnation !== current.incarnation) throw new Error("Native receiver incarnation superseded");
    const previous = currentQuestion(store, current);
    if (previous?.state === "pending") throw new Error("A question is already pending");
    const q: Question = { ...current, version: 2, questionId: randomUUID(), ...data, state: "pending" };
    if (typeof data.name !== "string" || data.name.length > 200 || typeof data.agent !== "string" || data.agent.length > 200 || typeof data.question !== "string" || !data.question.trim() || Buffer.byteLength(data.question) > MAX_MESSAGE) throw new Error("Invalid question: must be nonempty and at most 16 KiB");
    encodedRecord(q);
    // A pointer to a missing record is deliberately blocking partial state. Never
    // create a second question after an uncertain publication.
    publish(join(store, "question-current.json"), { ...current, version: 2, questionId: q.questionId }, true);
    publish(questionPath(store, q.questionId), q);
    return q;
  }
  return { scan, observe, askQuestion, setAbortActive(active: boolean) {
    if (stopped) return;
    directory(root); directory(store);
    const manifest = readRecord(join(root, "current.json"));
    if (!validIdentity(manifest, current) || manifest.version !== 1 || manifest.incarnation !== current.incarnation) throw new Error("Native receiver incarnation superseded");
    turn = active ? randomUUID() : undefined;
    publishManifest();
  }, stop() { stopped = true; turn = undefined; clearInterval(timer); pending.clear(); } };
}

// Legacy signals may have older permissions, but must still be bounded regular
// files. Correlated signals receive the stricter private-record checks below.
export function readQuestionSignal(sessionFile: string): string {
  const fd = openSync(`${sessionFile}.ask`, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_RECORD || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw new Error("Unsafe question notification");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
// The signal is a pointer to the durable question, never the authority for it.
export function publishQuestionNotification(q: Question) {
  publish(`${q.sessionFile}.ask`, q, true);
}
// An absent store is compatible with an old child; an existing incomplete or
// invalid store is uncertainty, not permission to downgrade a notification.
export function assertLegacyQuestionReceiver(sessionFile: string, attempt: string): void {
  const target = identity(sessionFile, attempt), root = rootPath(sessionFile);
  if (!present(root)) return;
  directory(root);
  const manifest = readRecord(join(root, "current.json"));
  if (!validIdentity(manifest, target) || manifest.version !== 1) throw new Error("Native receiver identity mismatch or unsupported protocol");
  if (manifest.capabilities !== undefined && (!Array.isArray(manifest.capabilities) || !manifest.capabilities.every((v: unknown) => typeof v === "string"))) throw new Error("Malformed native receiver capabilities");
  if (manifest.capabilities?.includes("correlated-questions-v2")) throw new Error("Correlated receiver cannot issue a legacy question notification");
}
export function claimQuestionNotification(sessionFile: string, attempt: string, name: string, agent: string | undefined): Question | undefined {
  const target = identity(sessionFile, attempt), root = rootPath(sessionFile);
  const signal = readRecord(`${sessionFile}.ask`);
  directory(root);
  const manifest = readRecord(join(root, "current.json"));
  if (!validIdentity(manifest, target) || manifest.version !== 1 || !Array.isArray(manifest.capabilities) || !manifest.capabilities.includes("correlated-questions-v2")) throw new Error("Unsupported native question receiver");
  const store = join(root, manifest.incarnation); directory(store);
  if (!validIdentity(signal, manifest) || signal.version !== 2 || signal.incarnation !== manifest.incarnation || typeof signal.questionId !== "string") throw new Error("Malformed or stale question notification");
  const q = requirePending(store, manifest, signal.questionId);
  if (q.name !== name || q.agent !== (agent === undefined ? "" : agent) || signal.state !== q.state || signal.name !== q.name || signal.agent !== q.agent || signal.question !== q.question) throw new Error("Mismatched question notification");
  try { publish(join(store, `notification-${q.questionId}.json`), { ...q, state: "notification-intent" }); }
  catch (e: any) {
    if (e.code !== "EEXIST") throw e;
    const intent = readRecord(join(store, `notification-${q.questionId}.json`));
    if (intent.version !== q.version || intent.sessionFile !== q.sessionFile || intent.attempt !== q.attempt || intent.incarnation !== q.incarnation || intent.questionId !== q.questionId || intent.name !== q.name || intent.agent !== q.agent || intent.question !== q.question || intent.state !== "notification-intent") throw new Error("Conflicting question notification intent");
    return undefined;
  }
  return q;
}

export async function sendNativeMessage(options: { sessionFile: string; attempt: string; message: string; questionId?: string; signal?: AbortSignal; timeoutMs?: number }) {
  return sendNative(options);
}
export async function sendNativeAbortRequest(options: { sessionFile: string; attempt: string; signal?: AbortSignal; timeoutMs?: number }) {
  return sendNative({ ...options, abortRequest: true });
}
async function sendNative(options: { sessionFile: string; attempt: string; message?: string; abortRequest?: boolean; questionId?: string; signal?: AbortSignal; timeoutMs?: number }) {
  const target = identity(options.sessionFile, options.attempt);
  if (!options.abortRequest && (typeof options.message !== "string" || !options.message.trim() || Buffer.byteLength(options.message) > MAX_MESSAGE)) throw new Error("Native message must be nonempty and at most 16 KiB");
  if (options.signal?.aborted) throw new Error("Native message cancelled before publication");
  const root = rootPath(target.sessionFile);
  directory(root);
  const manifest = readRecord(join(root, "current.json"));
  if (!validIdentity(manifest, target) || manifest.version !== 1) throw new Error("Native receiver identity mismatch or unsupported protocol");
  const store = join(root, manifest.incarnation); directory(store);
  if (options.questionId !== undefined && (!Array.isArray(manifest.capabilities) || !manifest.capabilities.includes("correlated-questions-v2"))) throw new Error("Native receiver does not support correlated question replies");
  if (options.abortRequest && (!Array.isArray(manifest.capabilities) || !manifest.capabilities.every((value: unknown) => typeof value === "string") || !manifest.capabilities.includes("abort-request-v1"))) throw new Error("Native receiver does not support abort requests");
  if (options.abortRequest && (typeof manifest.abortTurn !== "string" || !UUID.test(manifest.abortTurn))) throw new Error("Native abort target is idle or stale");
  const envelope: Envelope = { version: options.abortRequest ? 3 : options.questionId === undefined ? 1 : 2, sessionFile: manifest.sessionFile, attempt: manifest.attempt, incarnation: manifest.incarnation, id: randomUUID(), ...(options.abortRequest ? { kind: "abort-request" as const, turn: manifest.abortTurn } : { message: options.message, ...(options.questionId === undefined ? {} : { kind: "reply" as const, questionId: options.questionId }) }) };
  if (options.questionId !== undefined) requirePending(store, manifest, options.questionId);
  // Validate every record shape before creating a visible slot.
  for (const record of [envelope, { ...envelope, state: "dispatching" }, { ...envelope, status: "runtime-observed" }, { ...envelope, status: "failed", reason: "question-pending" }, { ...envelope, status: "failed", reason: "sdk-error" }]) encodedRecord(record);
  if (options.questionId !== undefined) {
    try { publish(join(store, `reply-${options.questionId}.json`), { ...envelope, state: "reply-intent" }); }
    catch (e: any) { if (e.code === "EEXIST") throw new Error("Question reply intent already exists; outcome may be uncertain, inspect before retrying", { cause: e }); throw new Error("Question reply intent publication failed; inspect before retrying", { cause: e }); }
  }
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
      if (!same(envelope, receipt) || !roleOK(envelope, receipt, "receipt") || !(options.abortRequest ? ["abort-invoked", "failed"] : ["runtime-observed", "failed"]).includes(receipt.status)) throw new Error("Malformed or mismatched native receipt");
    } catch (e: any) { if (e.code !== "ENOENT") throw new Error(`Native message ${envelope.id} receipt error; delivery uncertain`, { cause: e }); }
    if (receipt) {
      if (receipt.status !== (options.abortRequest ? "abort-invoked" : "runtime-observed")) {
        if (receipt.reason === "idle-or-stale" && options.abortRequest) throw new Error(`Native abort request ${envelope.id} refused: target idle or stale`);
        if (receipt.reason === "receiver-validation" && options.abortRequest) throw new Error(`Native abort request ${envelope.id} receiver validation failed${receipt.code ? ` (${receipt.code})` : ""}; SDK not invoked; inspect retained records before retrying`);
        if (receipt.reason === "question-pending") throw new Error(`Native message ${envelope.id} refused: question pending; use an explicit correlated native reply`);
        throw new Error(`Native message ${envelope.id} SDK dispatch failed; delivery may be uncertain`);
      }
      if (envelope.kind === "reply") {
        try {
          const q = readQuestion(store, manifest, envelope.questionId!);
          if (q.state !== "answered" || q.answerId !== envelope.id) throw new Error("Mismatched answered question evidence");
        } catch (cause) { throw new Error(`Native reply ${envelope.id} lacks matching answered evidence; delivery uncertain, inspect before retrying`, { cause }); }
      }
      return { status: options.abortRequest ? "abort-invoked" as const : "runtime-observed" as const, id: envelope.id, attempt: envelope.attempt, incarnation: envelope.incarnation };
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
