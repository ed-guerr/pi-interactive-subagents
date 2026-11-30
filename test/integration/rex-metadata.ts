// Pure selected-field decoders for the Rex preview.25/API 24 exported metadata.
// They report metadata consistency only; none of these functions attests ownership.
import { posix } from "node:path";

type RecordValue = Record<string, unknown>;
type Identity = { endpoint: string; pid: number; instance_id: string; host_id: string };
export type RexAnchor = { sessionId: string; windowId: string; blockId: string; revision: number };

function record(value: unknown, field: string): RecordValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid Rex metadata: ${field}`);
  return value as RecordValue;
}
function id(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid Rex metadata: ${field}`);
  return value;
}
function integer(value: unknown, field: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new Error(`Invalid Rex metadata: ${field}`);
  return value;
}
function endpoint(value: unknown): string {
  const text = id(value, "endpoint");
  if (!text.startsWith("unix:///") || /[?#\\\s]/.test(text)) throw new Error("Invalid Rex metadata: endpoint");
  const encoded = text.slice("unix://".length);
  let path: string;
  try { path = decodeURIComponent(encoded); }
  catch { throw new Error("Invalid Rex metadata: endpoint"); }
  if (/[\u0000-\u001f\u007f\\]/.test(path) || /%2f/i.test(encoded) || path.endsWith("/") || posix.normalize(path) !== path || path.startsWith("//")) throw new Error("Invalid Rex metadata: endpoint");
  return text;
}
function identityFields(value: unknown): Identity {
  const r = record(value, "identity");
  return { endpoint: endpoint(r.endpoint), pid: integer(r.pid, "server PID", 1), instance_id: id(r.instance_id, "instance ID"), host_id: id(r.host_id, "host ID") };
}
export function decodeRexIdentity(value: unknown, expectation: unknown): Identity {
  const expected = identityFields(expectation), actual = identityFields(value), r = record(value, "identity");
  if (r.api_revision !== 24 || r.rex_version !== "0.1.0-preview.25") throw new Error("Unsupported Rex metadata version (requires 0.1.0-preview.25/API 24)");
  if (actual.endpoint !== expected.endpoint || actual.pid !== expected.pid || actual.instance_id !== expected.instance_id || actual.host_id !== expected.host_id) throw new Error("Rex server identity mismatch");
  return actual;
}
export function decodeRexReceipt(value: unknown): RexAnchor {
  const r = record(value, "receipt");
  const sessionId = id(r.session_id, "session ID");
  if (!Array.isArray(r.initial_windows) || r.initial_windows.length !== 1) throw new Error("Rex receipt requires exactly one initial window");
  const w = record(r.initial_windows[0], "window");
  if (!Array.isArray(w.block_ids) || w.block_ids.length !== 1) throw new Error("Rex receipt requires exactly one anchor block");
  return { sessionId, windowId: id(w.window_id, "window ID"), blockId: id(w.block_ids[0], "block ID"), revision: integer(w.revision, "revision", 0) };
}
function anchorFields(value: unknown): RexAnchor {
  const a = record(value, "anchor");
  return { sessionId: id(a.sessionId, "session ID"), windowId: id(a.windowId, "window ID"), blockId: id(a.blockId, "block ID"), revision: integer(a.revision, "revision", 0) };
}
export function joinRexBlock(value: unknown, receipt: unknown, expectedHost: unknown): { blockId: string; windowId: string; hostId: string } {
  const a = anchorFields(receipt), hostId = id(expectedHost, "expected host ID");
  const b = record(record(value, "description").block, "block");
  const blockId = id(b.block_id, "block ID"), windowId = id(b.window_id, "window ID"), actualHost = id(b.host_id, "host ID");
  if (blockId !== a.blockId || windowId !== a.windowId || actualHost !== hostId || b.creator_name !== "com.superlogical.terminal" || b.placement !== "placed") throw new Error("Rex block identity or placement mismatch");
  return { blockId, windowId, hostId };
}
export function decodeRexProcess(value: unknown, originalChildPid: unknown): { state: "unknown" } | { state: "reported-running"; childPid: number } | { state: "reported-exit"; exitCode: number; childPid?: number } {
  const expected = integer(originalChildPid, "original child PID", 1), r = record(value, "process");
  let childPid: number | undefined;
  if (Object.hasOwn(r, "child") && r.child !== null) {
    childPid = integer(record(r.child, "child").pid, "child PID", 1);
    if (childPid !== expected) throw new Error("Rex original child PID mismatch");
  }
  if (!Object.hasOwn(r, "last_exit")) throw new Error("Invalid Rex metadata: missing last_exit");
  if (r.last_exit === null) return childPid === undefined ? { state: "unknown" } : { state: "reported-running", childPid };
  const exitCode = integer(record(r.last_exit, "last_exit").exit_code, "exit code", Number.MIN_SAFE_INTEGER);
  return childPid === undefined ? { state: "reported-exit", exitCode } : { state: "reported-exit", exitCode, childPid };
}
