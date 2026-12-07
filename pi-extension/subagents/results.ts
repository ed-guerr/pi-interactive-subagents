import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { canonicalResultSessionPath, extractAssistantEvidence, extractStructuredFinalResponse, type RunningSubagent, type SubagentResult, type CliTranscript } from "./runtime.ts";
import { readStructuredContract } from "./structured-output-contract.ts";
import { StructuredOutputValidator, type Outcome, type SchemaDescriptor } from "./structured-output.ts";
import { getNewEntries } from "./session.ts";
import { validateWorkspaceSession, type WorkspaceBinding } from "./workspaces.ts";

const SUMMARY_LIMIT = 8 * 1024;
const ENVELOPE_LIMIT = 64 * 1024;
const OUTPUT_LIMIT = 16 * 1024 * 1024;
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const bounded = (s: string, limit: number) => new TextDecoder().decode(Buffer.from(s.slice(0, limit + 1)).subarray(0, limit), { stream: true });
const uid = () => typeof process.getuid === "function" ? process.getuid() : undefined;

function safeString(s: unknown, label: string, max: number): asserts s is string {
  if (typeof s !== "string" || !s || bytes(s) > max || s.includes("\0")) throw new Error(`Invalid result ${label}`);
}
function validateNode(path: string, kind: "directory" | "file") {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || (kind === "directory" ? !st.isDirectory() : !st.isFile())) throw new Error(`Invalid ${kind} artifact (symlink or type): ${path}`);
  if ((uid() !== undefined && st.uid !== uid()) || (st.mode & 0o7777) !== (kind === "directory" ? 0o700 : 0o600)) throw new Error(`Unsafe ${kind} artifact owner or permissions: ${path}`);
  if (kind === "file" && st.nlink !== 1) throw new Error(`Invalid artifact link count: ${path}`);
  return st;
}
function syncDir(path: string) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function readPrivate(path: string, max: number): Buffer {
  if (!constants.O_NONBLOCK || !constants.O_NOFOLLOW) throw new Error("Safe artifact reads unavailable");
  const before = validateNode(path, "file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 || (uid() !== undefined && st.uid !== uid()) || st.size > max) throw new Error(`Invalid artifact bounds or identity: ${path}`);
    const data = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new Error(`Invalid artifact length: ${path}`);
      offset += count;
    }
    const extra = Buffer.alloc(1);
    const after = fstatSync(fd);
    if (readSync(fd, extra, 0, 1, offset) !== 0 || after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) throw new Error(`Invalid artifact length or mutation: ${path}`);
    return data;
  } finally { closeSync(fd); }
}
// A hard-link publication cannot replace an existing record. Any failure leaves
// its temporary/partial state in place for inspection; it is never adopted.
function publishFile(path: string, data: Buffer) {
  const dir = dirname(path);
  const temp = join(dir, `.pending-${randomBytes(16).toString("hex")}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  linkSync(temp, path);
  syncDir(dir);
  unlinkSync(temp);
  syncDir(dir);
}
function binding(running: RunningSubagent) {
  safeString(running.id, "attempt id", 1024); safeString(running.name, "name", 1024);
  if (typeof running.task !== "string") throw new Error("Invalid result task");
  if (!Number.isSafeInteger(running.startTime) || running.startTime < 0) throw new Error("Invalid result attempt time");
  const runner = running.cli ?? "pi";
  safeString(runner, "runner", 128);
  if (/[\x00-\x1f\x7f]/.test(running.id + running.name + runner)) throw new Error("Invalid result identity characters");
  return { id: running.id, session: canonicalResultSessionPath(running.sessionFile), runner, name: running.name, taskDigest: hash(running.task), startTime: running.startTime };
}
type Binding = ReturnType<typeof binding>;
type Output = { state: "available" | "overflow" | "missing"; kind: "assistant" | "cli-capture" | "missing"; bytes: number; sha256?: string; path?: string };
export interface AttemptEnvelope {
  version: 1 | 2 | 3 | 4; binding: Binding; outcome: "complete" | "unknown" | "failed" | "cancelled";
  failure: "runtime" | "provider" | "extraction" | "reported-exit" | "watcher-cancelled" | "assistant-aborted" | null;
  process: { reportedExitCode: number | null; osExit: "unavailable" };
  verification: "unavailable" | StructuredVerification; workspace: "unavailable" | { version: 1; identity: WorkspaceBinding; integrated: false } | { version: 2; identity: WorkspaceBinding; name: string; access: "write" | "review"; integrated: false }; checks: "unavailable";
  summary: string; output: Output; transcript: CliTranscript | null; resumed: boolean; sessionId: string | null;
}
type StructuredVerification = { status: "valid" | "invalid" | "unavailable" | "cancelled"; reason: string | null; schemaDigest: string; contract: "available" | "unavailable"; start: number; end: number; input: { state: "available"; bytes: number; sha256: string } | { state: "missing" } };
type StructuredSnapshot = Readonly<{ binding: Readonly<Binding>; schemaDigest: string; descriptor: SchemaDescriptor | undefined; start: number; end: number; output: string | undefined; contract: "available" | "unavailable"; evidence: "available" | "unavailable" }>;
type StructuredProof = Readonly<{ snapshot: StructuredSnapshot; outcome: Readonly<Outcome> }>;
const unavailableReasons = ["validation-error", "output-complexity", "output-number-unsupported", "schema-compile", "schema-engine-unsupported", "string-uniqueness-unsupported", "disposed", "cleanup-uncertain", "capacity", "timeout", "malformed-reply", "worker-error", "worker-exit", "worker-start", "output-size", "contract-unavailable", "evidence-unavailable", "validator-failed", "validator-input-invalid"];
function validVerification(v: any, o: Output): v is StructuredVerification {
  if (!exactKeys(v, ["status", "reason", "schemaDigest", "contract", "start", "end", "input"]) || !validDigest(v.schemaDigest) || !["valid", "invalid", "unavailable", "cancelled"].includes(v.status) || !["available", "unavailable"].includes(v.contract) || !Number.isSafeInteger(v.start) || !Number.isSafeInteger(v.end) || v.start < 0 || v.end < v.start || !o) return false;
  if (v.status === "valid" ? v.reason !== null : v.status === "invalid" ? !["invalid-json", "schema-mismatch"].includes(v.reason) : v.status === "cancelled" ? !["aborted", "disposed"].includes(v.reason) : !unavailableReasons.includes(v.reason)) return false;
  if (v.contract === "unavailable" && !(v.status === "unavailable" && v.reason === "contract-unavailable") && v.status !== "cancelled") return false;
  if (v.status === "unavailable" && v.reason === "contract-unavailable" && v.contract !== "unavailable") return false;
  if (v.input?.state === "missing") return exactKeys(v.input, ["state"]) && (v.status === "cancelled" || (v.status === "unavailable" && ["evidence-unavailable", "contract-unavailable", "cleanup-uncertain"].includes(v.reason))) && o.state === "missing";
  if (v.reason === "evidence-unavailable" || (v.reason === "output-size" && o.state !== "overflow")) return false;
  if (o.state === "overflow" && !(v.status === "cancelled" || (v.status === "unavailable" && ["output-size", "contract-unavailable", "cleanup-uncertain"].includes(v.reason)))) return false;
  return exactKeys(v.input, ["state", "bytes", "sha256"]) && v.input.state === "available" && o.kind === "assistant" && ["available", "overflow"].includes(o.state) && v.input.bytes === o.bytes && v.input.sha256 === o.sha256 && !(v.status === "valid" && o.bytes === 0);
}
function markerDigest(running: RunningSubagent): string {
  const marker = running.structuredOutput;
  if (!exactKeys(marker, ["version", "digest"]) || marker!.version !== 1 || !validDigest(marker!.digest)) throw new Error("Invalid structured contract marker");
  return marker!.digest;
}
/** Capture before validation; consumers must pass this same immutable snapshot to proof creation. */
export function captureStructuredResultSnapshot(running: RunningSubagent, start: number | undefined, end?: number): StructuredSnapshot {
  const b = Object.freeze(binding(running)), schemaDigest = markerDigest(running);
  if (b.runner !== "pi" || (start !== undefined && (!Number.isSafeInteger(start) || start < 0)) || (end !== undefined && (!Number.isSafeInteger(end) || end < (start ?? 0)))) throw new Error("Invalid structured snapshot boundary or runner");
  const boundaryKnown = start !== undefined;
  start ??= 0;
  let descriptor: SchemaDescriptor | undefined;
  try { descriptor = readStructuredContract(b.session, running.structuredOutput); } catch { /* Translated to explicit contract-unavailable below. */ }
  const contract = descriptor ? "available" as const : "unavailable" as const;
  let output: string | undefined;
  try {
    const entries = getNewEntries(running.sessionFile, 0);
    end ??= entries.length;
    if (boundaryKnown) {
      const evidence = extractStructuredFinalResponse(entries, start, end);
      if (evidence.status === "available") output = evidence.text;
    }
  } catch { /* Explicit evidence-unavailable state is recorded in the result. */ }
  end ??= start;
  if (end < start) end = start;
  return Object.freeze({ binding: b, schemaDigest, descriptor, start, end, output, contract, evidence: output === undefined ? "unavailable" : "available" });
}
/** The caller owns validator disposal and cancellation. Validate exactly this frozen snapshot. */
export async function createStructuredResultProof(snapshot: StructuredSnapshot, validator: Pick<StructuredOutputValidator, "validate">, options: { signal?: AbortSignal } = {}): Promise<StructuredProof> {
  let outcome: Outcome;
  if (options.signal?.aborted) outcome = { status: "cancelled", reason: "aborted" };
  else if (!snapshot.descriptor) outcome = { status: "unavailable", reason: "contract-unavailable" };
  else if (snapshot.output === undefined) outcome = { status: "unavailable", reason: "evidence-unavailable" };
  else {
    let abort: (() => void) | undefined;
    try {
      const validation = validator.validate(snapshot.descriptor, snapshot.output, options);
      if (options.signal) {
        const signal = options.signal;
        const cancelled = new Promise<Outcome>(resolve => {
          abort = () => resolve({ status: "cancelled", reason: "aborted" });
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        });
        outcome = await Promise.race([validation, cancelled]);
      } else outcome = await validation;
    } catch { outcome = options.signal?.aborted ? { status: "cancelled", reason: "aborted" } : { status: "unavailable", reason: "validator-failed" }; }
    finally { if (abort) options.signal?.removeEventListener("abort", abort); }
    if (outcome.status === "invalid" && ["descriptor-invalid", "output-type"].includes(outcome.reason)) outcome = { status: "unavailable", reason: "validator-input-invalid" };
  }
  if (options.signal?.aborted) outcome = { status: "cancelled", reason: "aborted" };
  return Object.freeze({ snapshot, outcome: Object.freeze({ ...outcome }) });
}
function paths(b: Binding) {
  const root = `${b.session}.results`;
  const attempt = join(root, hash(b.id));
  return { root, attempt, resultRef: join(attempt, "result.json"), output: join(attempt, "output.txt"), intent: join(attempt, "notification.json") };
}
function exactKeys(value: any, keys: string[]) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === keys.slice().sort().join(",");
}
function validDigest(s: unknown) { return typeof s === "string" && /^[a-f0-9]{64}$/.test(s); }
function parseEnvelope(data: Buffer, expected: Binding, p: ReturnType<typeof paths>, running: RunningSubagent): AttemptEnvelope {
  let e: any;
  try { e = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)); } catch { throw new Error("Invalid result envelope JSON or UTF-8"); }
  if (e?.version === 1 && running.structuredOutput !== undefined) throw new Error("Structured verification cannot use a legacy result");
  const workspaceValid = running.workspace !== undefined && e.workspace?.integrated === false && JSON.stringify(e.workspace.identity) === JSON.stringify(running.workspace) && ((e.version === 3 && exactKeys(e.workspace, ["version", "identity", "integrated"]) && e.workspace.version === 1) || (e.version === 4 && exactKeys(e.workspace, ["version", "identity", "name", "access", "integrated"]) && e.workspace.version === 2 && running.workspaceClaim !== undefined && e.workspace.name === running.workspaceClaim.name && e.workspace.access === running.workspaceClaim.access));
  if (workspaceValid) validateWorkspaceSession({ version: 1, workspace: running.workspace!, childSession: running.sessionFile });
  if (!exactKeys(e, ["version", "binding", "outcome", "failure", "process", "verification", "workspace", "checks", "summary", "output", "transcript", "resumed", "sessionId"]) || ![1, 2, 3, 4].includes(e.version) || JSON.stringify(e.binding) !== JSON.stringify(expected) || !["complete", "unknown", "failed", "cancelled"].includes(e.outcome) || !exactKeys(e.process, ["reportedExitCode", "osExit"]) || !(e.process.reportedExitCode === null || Number.isSafeInteger(e.process.reportedExitCode)) || e.process.osExit !== "unavailable" || (running.structuredOutput === undefined ? e.verification !== "unavailable" || e.version === 2 : e.version === 1 || expected.runner !== "pi" || !validVerification(e.verification, e.output) || e.verification.schemaDigest !== markerDigest(running) || (e.verification.contract === "available" && e.verification.schemaDigest !== readStructuredContract(expected.session, running.structuredOutput)?.digest)) || ([3, 4].includes(e.version) ? !workspaceValid : e.workspace !== "unavailable" || running.workspace !== undefined) || e.checks !== "unavailable" || typeof e.summary !== "string" || bytes(e.summary) > SUMMARY_LIMIT || typeof e.resumed !== "boolean" || !(e.sessionId === null || (typeof e.sessionId === "string" && bytes(e.sessionId) <= 1024))) throw new Error("Invalid result envelope schema or identity");
  const t = e.transcript;
  if (expected.runner === "pi") { if (t !== null) throw new Error("Invalid native transcript evidence"); }
  else if (!t || !["available", "missing", "copy-failed"].includes(t.state) || (t.state === "available" ? (!exactKeys(t, ["state", "path", "bytes", "sha256"]) || t.path !== `${expected.session}.cli-${hash(expected.id)}.jsonl` || !Number.isSafeInteger(t.bytes) || t.bytes < 0 || t.bytes > OUTPUT_LIMIT || !validDigest(t.sha256)) : !exactKeys(t, ["state"]))) throw new Error("Invalid CLI transcript evidence");
  else if (t.state === "available") {
    const transcript = readPrivate(t.path, OUTPUT_LIMIT);
    if (transcript.length !== t.bytes || hash(transcript) !== t.sha256) throw new Error("Invalid CLI transcript digest or size");
  }
  const o = e.output;
  if (!o || !["available", "overflow", "missing"].includes(o.state) || !["assistant", "cli-capture", "missing"].includes(o.kind) || !Number.isSafeInteger(o.bytes) || o.bytes < 0) throw new Error("Invalid output evidence");
  if (o.state === "missing") {
    if (!exactKeys(o, ["state", "kind", "bytes"]) || o.kind !== "missing" || o.bytes !== 0) throw new Error("Invalid missing output evidence");
  } else {
    if (!validDigest(o.sha256) || o.kind === "missing") throw new Error("Invalid output digest or kind");
    if (o.state === "available") {
      if (!exactKeys(o, ["state", "kind", "bytes", "sha256", "path"]) || o.path !== p.output || o.bytes < (e.version !== 1 && running.structuredOutput !== undefined ? 0 : 1) || o.bytes > OUTPUT_LIMIT) throw new Error("Invalid output artifact reference");
      const output = readPrivate(p.output, OUTPUT_LIMIT);
      if (output.length !== o.bytes || hash(output) !== o.sha256) throw new Error("Invalid output artifact digest or size");
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(output); } catch { throw new Error("Invalid output artifact UTF-8"); }
      if (bounded(text, SUMMARY_LIMIT) !== e.summary) throw new Error("Invalid output summary");
    } else if (!exactKeys(o, ["state", "kind", "bytes", "sha256"]) || o.bytes <= OUTPUT_LIMIT) throw new Error("Invalid overflow output evidence");
  }
  if ((e.outcome === "complete" && (o.state === "missing" || (e.process.reportedExitCode !== null && e.process.reportedExitCode !== 0))) || (e.outcome === "unknown" && o.state !== "missing" && !(e.version !== 1 && running.structuredOutput !== undefined && o.state === "available" && o.bytes === 0)) || (o.state === "missing" && e.summary !== "No assistant output available.") || (e.outcome === "failed" && !["runtime", "provider", "extraction", "reported-exit"].includes(e.failure)) || (e.outcome === "cancelled" && !["watcher-cancelled", "assistant-aborted"].includes(e.failure)) || (["complete", "unknown"].includes(e.outcome) && e.failure !== null)) throw new Error("Invalid result outcome evidence");
  return e;
}
function rootMarker(b: Binding) { return Buffer.from(JSON.stringify({ version: 1, sessionDigest: hash(b.session) })); }
function validateRoot(b: Binding, p: ReturnType<typeof paths>) {
  validateNode(p.root, "directory");
  if (!readPrivate(join(p.root, "root.json"), 1024).equals(rootMarker(b))) throw new Error("Invalid results root identity");
}
function ensureRoot(b: Binding, p: ReturnType<typeof paths>) {
  let fresh = false;
  try { mkdirSync(p.root, { mode: 0o700 }); fresh = true; syncDir(dirname(p.root)); }
  catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  validateNode(p.root, "directory");
  if (fresh) publishFile(join(p.root, "root.json"), rootMarker(b));
  validateRoot(b, p);
}
export function readAttemptResult(resultRef: string, running: RunningSubagent): AttemptEnvelope {
  const b = binding(running), p = paths(b);
  if (resultRef !== p.resultRef) throw new Error("Result reference identity mismatch");
  validateRoot(b, p); validateNode(p.attempt, "directory");
  return parseEnvelope(readPrivate(p.resultRef, ENVELOPE_LIMIT), b, p, running);
}
function buildEnvelope(running: RunningSubagent, result: SubagentResult, resumed: boolean, b: Binding, p: ReturnType<typeof paths>): { envelope: AttemptEnvelope; output?: Buffer } {
  const text = result.outputKind !== "missing" && typeof result.output === "string" && result.output.length ? result.output : undefined;
  const kind = text ? result.outputKind : "missing";
  if (text && kind !== "assistant" && kind !== "cli-capture") throw new Error("Invalid result output kind");
  const length = text ? bytes(text) : 0;
  const output = text && length <= OUTPUT_LIMIT ? Buffer.from(text, "utf8") : undefined;
  let evidence: Output = { state: "missing", kind: "missing", bytes: 0 };
  if (text) evidence = length > OUTPUT_LIMIT ? { state: "overflow", kind: kind as "assistant" | "cli-capture", bytes: length, sha256: hash(text) } : { state: "available", kind: kind as "assistant" | "cli-capture", bytes: length, sha256: hash(output!), path: p.output };
  const failure = result.error === "cancelled" ? "watcher-cancelled" : result.error === "result extraction failed" ? "extraction" : result.error ? "runtime" : result.errorMessage ? "provider" : result.assistantAborted ? "assistant-aborted" : result.exitCode !== 0 ? "reported-exit" : null;
  const outcome = failure === "watcher-cancelled" || failure === "assistant-aborted" ? "cancelled" : failure ? "failed" : text ? "complete" : "unknown";
  const summary = text ? bounded(text, SUMMARY_LIMIT) : "No assistant output available.";
  const sessionId = result.sessionId ?? result.claudeSessionId ?? null;
  if (sessionId !== null) safeString(sessionId, "session id", 1024);
  const transcript = b.runner === "pi" ? null : result.transcript ?? { state: "missing" as const };
  return { envelope: { version: 1, binding: b, outcome, failure, process: { reportedExitCode: Number.isSafeInteger(result.reportedExitCode) ? result.reportedExitCode! : null, osExit: "unavailable" }, verification: "unavailable", workspace: "unavailable", checks: "unavailable", summary, output: evidence, transcript, resumed, sessionId }, ...(output && evidence.state === "available" ? { output } : {}) };
}
export interface ResultNotification { customType: "subagent_result"; content: string; display: true; details: { name: string; resultRef: string; sessionFile: string; attemptId: string; taskDigest: string; reportedExitCode: number | null; outcome: AttemptEnvelope["outcome"]; sessionId?: string; workspace?: { path: string; branch: string; integrated: false; name?: string; access?: "write" | "review" } } }
function notification(e: AttemptEnvelope, ref: string, workspace?: RunningSubagent["workspace"]): ResultNotification {
  const name = bounded(e.binding.name, 512);
  const status = e.outcome === "cancelled" ? `${e.failure === "assistant-aborted" ? "assistant aborted" : "watcher cancellation observed"}; child termination is not established` : e.outcome === "complete" ? "response available; task not verified" : e.version !== 1 && e.verification !== "unavailable" && e.outcome === "unknown" && e.output.state === "available" && e.output.bytes === 0 ? "complete empty response; task not verified" : e.outcome === "failed" ? `failed (${e.failure})` : "outcome unknown; output missing";
  const qualifier = e.transcript ? `\nCLI capture may be incomplete; transcript ${e.transcript.state === "available" ? `copy: ${e.transcript.path}` : `${e.transcript.state}; original capture retained when possible`}.` : e.output.state === "overflow" ? "\nOutput exceeds the 16 MiB artifact limit; only the bounded summary and original session reference are retained." : "";
  const follow = workspace ? `\n\nRetained workspace${e.workspace !== "unavailable" && e.workspace.version === 2 ? ` ${JSON.stringify(e.workspace.name)} (${e.workspace.access})` : ""}: ${workspace.path}; branch: ${workspace.branch}. Original checkout was not integrated. This result does not establish independent review, check results or freshness. If needed, use subagent_workspace_info to discover compatible roles and checks; for revisions retain this same named workspace using original-loadout resume or named write reuse, never allocate a replacement for uncertain ownership. After a completed retained edit, obtain scoped read-only Git status and diff; start read-only review with that context in the same workspace, asking the restricted reviewer to read actual files and disclose limits. End the turn and await matching review automatic completion, then while quiescent inspect the OLD historical check using subagent_check_status. Next run the current configured check using subagent_check, then inspect the NEW check attempt with subagent_check_status. Do not batch freshness inspection with starting or resuming a child or an active review. After a known active review completes, a read-only observation may be made once with that changed precondition; do not replay mutations or checks. If ownership is uncertain or unavailable, stop and report it; never clear claims. Wait for matching automatic completion after launch or resume; acknowledgements are not completion and do not poll. Managed reuse requires compatible quiescent ownership.` : e.resumed ? "" : `\n\nIf needed, resume with subagent_message({ name: ${JSON.stringify(e.binding.name)}, message: "<your follow-up>" }).`;
  const structuredStatus = e.version !== 1 && e.verification !== "unavailable" ? `\nStructured schema verification: ${e.verification.status}; task and checks not verified.` : "";
  const prefix = `Sub-agent ${JSON.stringify(name)}: ${status}.${structuredStatus}\nResult: ${ref}\n${e.transcript ? "Session identity (not CLI output)" : "Session"}: ${e.binding.session}${qualifier}\n\n`;
  const summary = bounded(e.summary, Math.max(0, 16384 - bytes(prefix) - bytes(follow)));
  return { customType: "subagent_result", content: `${prefix}${summary}${follow}`, display: true, details: { name: e.binding.name, resultRef: ref, sessionFile: e.binding.session, attemptId: e.binding.id, taskDigest: e.binding.taskDigest, reportedExitCode: e.process.reportedExitCode, outcome: e.outcome, ...(e.sessionId ? { sessionId: e.sessionId } : {}), ...(workspace ? { workspace: { path: workspace.path, branch: workspace.branch, integrated: false as const, ...(e.workspace !== "unavailable" && e.workspace.version === 2 ? { name: e.workspace.name, access: e.workspace.access } : {}) } } : {}) } };
}
/** The same production delivery boundary for initial and resumed watchers. */
export function publishWatchedResult(running: RunningSubagent, result: SubagentResult, options: { resumed: boolean; entryCountBefore?: number; sessionId?: string }, send: (message: ResultNotification) => void) {
  let current = result;
  if (options.resumed) {
    if (!Number.isSafeInteger(options.entryCountBefore) || options.entryCountBefore! < 0) throw new Error("Invalid resumed result boundary");
    let output: string | undefined;
    let providerError = false;
    let aborted = false;
    let extractionError = false;
    if (!result.error) {
      try {
        const entries = getNewEntries(running.sessionFile, 0);
        if (entries.length < options.entryCountBefore!) throw new Error("Session shortened across resumed attempt");
        const evidence = extractAssistantEvidence(entries.slice(options.entryCountBefore!));
        ({ output, providerError } = evidence);
        aborted = evidence.aborted ?? false;
      } catch (e: any) { if (e?.code !== "ENOENT") extractionError = true; }
    }
    current = { ...result, assistantAborted: aborted, errorMessage: result.providerErrorFromSession ? undefined : result.errorMessage, output, outputKind: output ? "assistant" : "missing", ...(providerError ? { errorMessage: "Provider/agent error in session" } : {}), ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(extractionError ? { error: "result extraction failed" } : {}) };
  }
  return publishAttemptResult(running, current, { resumed: options.resumed }, send);
}

/** Publish before notification. Intent means a send was attempted, not accepted. */
export function publishAttemptResult(running: RunningSubagent, result: SubagentResult, options: { resumed: boolean; structured?: StructuredProof; suppressNotification?: boolean }, send: (message: ResultNotification) => void): { resultRef: string; notified: boolean } {
  if ((running.structuredOutput !== undefined) !== (options.structured !== undefined)) throw new Error("Structured result verification proof required");
  const b = binding(running), p = paths(b);
  if (typeof options.resumed !== "boolean" || result.name !== running.name || result.task !== running.task || (result.sessionFile !== undefined && result.sessionFile !== running.sessionFile) || !Number.isSafeInteger(result.exitCode) || (result.reportedExitCode !== undefined && (!Number.isSafeInteger(result.reportedExitCode) || result.reportedExitCode !== result.exitCode)) || (result.output !== undefined && typeof result.output !== "string") || (result.outputKind !== undefined && !["assistant", "cli-capture", "missing"].includes(result.outputKind)) || (result.output && (!result.outputKind || result.outputKind === "missing"))) throw new Error("Invalid result binding, output or process evidence");
  let { envelope, output } = buildEnvelope(running, result, options.resumed, b, p);
  if (options.structured) {
    const proof = options.structured, snapshot = proof.snapshot;
    if (!Object.isFrozen(proof) || !Object.isFrozen(snapshot) || !Object.isFrozen(snapshot?.binding) || !Object.isFrozen(proof.outcome) || !exactKeys(proof, ["snapshot", "outcome"]) || !exactKeys(snapshot, ["binding", "schemaDigest", "descriptor", "start", "end", "output", "contract", "evidence"]) || JSON.stringify(snapshot.binding) !== JSON.stringify(b) || snapshot.schemaDigest !== markerDigest(running) || b.runner !== "pi" || !["available", "unavailable"].includes(snapshot.contract) || (snapshot.contract === "available" ? !snapshot.descriptor || !Object.isFrozen(snapshot.descriptor) || snapshot.descriptor.digest !== snapshot.schemaDigest : snapshot.descriptor !== undefined) || !["available", "unavailable"].includes(snapshot.evidence) || (snapshot.evidence === "available") !== (typeof snapshot.output === "string")) throw new Error("Invalid structured result proof binding or identity");
    let contract = snapshot.contract;
    if (contract === "available") { try { readStructuredContract(b.session, running.structuredOutput); } catch { contract = "unavailable"; } }
    const text = snapshot.output;
    const current = { ...result, output: text, outputKind: text === undefined ? "missing" as const : "assistant" as const };
    ({ envelope, output } = buildEnvelope(running, current, options.resumed, b, p));
    if (text === "") {
      output = Buffer.alloc(0);
      envelope.output = { state: "available", kind: "assistant", bytes: 0, sha256: hash(output), path: p.output };
      envelope.summary = "";
    }
    let outcome: Outcome = proof.outcome;
    if (outcome.status !== "cancelled") {
      if (contract === "unavailable") outcome = { status: "unavailable", reason: "contract-unavailable" };
      else if (!(outcome.status === "unavailable" && outcome.reason === "cleanup-uncertain")) {
        if (snapshot.evidence === "unavailable") outcome = { status: "unavailable", reason: "evidence-unavailable" };
        else if (envelope.output.state === "overflow") outcome = { status: "unavailable", reason: "output-size" };
      }
    }
    const v: StructuredVerification = { status: outcome.status, reason: outcome.status === "valid" ? null : outcome.reason, schemaDigest: snapshot.schemaDigest, contract, start: snapshot.start, end: snapshot.end, input: text === undefined ? { state: "missing" } : { state: "available", bytes: bytes(text), sha256: hash(text) } };
    if (!validVerification(v, envelope.output)) throw new Error("Invalid structured result verification proof");
    envelope.version = 2; envelope.verification = v;
  }
  if (running.workspace) {
    validateWorkspaceSession({ version: 1, workspace: running.workspace, childSession: running.sessionFile });
    if (running.workspaceClaim) {
      envelope.version = 4;
      envelope.workspace = { version: 2, identity: running.workspace, name: running.workspaceClaim.name, access: running.workspaceClaim.access, integrated: false };
    } else {
      envelope.version = 3;
      envelope.workspace = { version: 1, identity: running.workspace, integrated: false };
    }
  }
  const encoded = Buffer.from(JSON.stringify(envelope));
  if (encoded.length > ENVELOPE_LIMIT) throw new Error("Result envelope exceeds size limit");
  ensureRoot(b, p);
  let fresh = false;
  try { mkdirSync(p.attempt, { mode: 0o700 }); fresh = true; syncDir(p.root); }
  catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  validateNode(p.attempt, "directory");
  const intent = Buffer.from(JSON.stringify({ version: 1, resultDigest: hash(encoded), state: "attempted" }));
  if (fresh) {
    if (output) publishFile(p.output, output);
    publishFile(p.resultRef, encoded);
  } else {
    let retained: AttemptEnvelope;
    try { retained = readAttemptResult(p.resultRef, running); } catch (e: any) { throw new Error("Partial or invalid result envelope/artifact", { cause: e }); }
    if (JSON.stringify(retained) !== JSON.stringify(envelope)) throw new Error("Conflicting result for existing attempt");
    if (options.suppressNotification) return { resultRef: p.resultRef, notified: false };
    let existing: Buffer;
    try { existing = readPrivate(p.intent, 1024); } catch (e: any) { throw new Error("Partial or invalid notification intent", { cause: e }); }
    if (!existing.equals(intent)) throw new Error("Invalid notification intent");
    return { resultRef: p.resultRef, notified: false };
  }
  // Validate the committed bytes before any notification, including fresh records.
  const retained = readAttemptResult(p.resultRef, running);
  if (options.suppressNotification) return { resultRef: p.resultRef, notified: false };
  try { publishFile(p.intent, intent); }
  catch (e: any) {
    if (e?.code !== "EEXIST") throw e;
    const existing = readPrivate(p.intent, 1024);
    if (!existing.equals(intent)) throw new Error("Invalid notification intent");
    return { resultRef: p.resultRef, notified: false };
  }
  try { send(notification(retained, p.resultRef, running.workspace)); }
  catch (e) { throw new Error("Result notification attempt failed; delivery is uncertain and will not be retried", { cause: e }); }
  return { resultRef: p.resultRef, notified: true };
}

/** The attempt lost publication ownership before its first durable mutation. */
export class PublicationSupersededError extends Error {
  constructor() { super("Structured publication superseded before commit"); }
}

/** Owns validation only; it never stops or claims to stop a child process. */
export function createStructuredResultPublicationOwner(options: {
  validator?: Pick<StructuredOutputValidator, "validate" | "dispose">;
  send: (message: ResultNotification) => void;
  diagnose: (operation: string) => void;
}) {
  const validator = options.validator ?? new StructuredOutputValidator();
  const controller = new AbortController();
  const defaultOwner = Symbol("default publication owner");
  const jobs = new Map<string, Map<object | symbol, Promise<{ resultRef: string; notified: boolean }>>>();
  let closing: Promise<void> | undefined;
  let disposal: Promise<boolean> | undefined;
  function publish(running: RunningSubagent, result: SubagentResult, attempt: { resumed: boolean; entryCountBefore?: number; sessionId?: string; snapshot?: StructuredSnapshot; ownership?: { identity: object; admit: () => boolean } }) {
    const b = binding(running), key = JSON.stringify(b), identity = attempt.ownership?.identity ?? defaultOwner;
    const previous = jobs.get(key)?.get(identity);
    if (previous) return previous;
    // Both boundaries and all input are captured synchronously, before validation awaits.
    const snapshot = attempt.snapshot ?? captureStructuredResultSnapshot(running, attempt.entryCountBefore);
    const job = (async () => {
      let proof = await createStructuredResultProof(snapshot, validator, { signal: controller.signal });
      if (controller.signal.aborted && disposal && !(await disposal)) {
        proof = Object.freeze({ snapshot, outcome: Object.freeze({ status: "unavailable" as const, reason: "cleanup-uncertain" }) });
      }
      const current = attempt.sessionId ? { ...result, sessionId: attempt.sessionId } : result;
      // No await between this ownership check and the synchronous durable commit.
      if (attempt.ownership && !attempt.ownership.admit()) throw new PublicationSupersededError();
      return publishAttemptResult(running, current, { resumed: attempt.resumed, structured: proof, suppressNotification: controller.signal.aborted }, options.send);
    })();
    const owners = jobs.get(key) ?? new Map(); owners.set(identity, job); jobs.set(key, owners);
    const remove = () => { if (owners.get(identity) === job) owners.delete(identity); if (!owners.size && jobs.get(key) === owners) jobs.delete(key); };
    void job.then(remove, remove);
    return job;
  }
  function close(): Promise<void> {
    if (!closing) {
      controller.abort();
      disposal = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(() => validator.dispose()),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("cleanup deadline")), 2500); }),
          ]);
          return true;
        } catch { options.diagnose("structured validation cleanup uncertain"); return false; }
        finally { if (timer) clearTimeout(timer); }
      })();
      closing = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled([disposal!, ...Array.from(jobs.values()).flatMap(owners => [...owners.values()])]),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("job cleanup deadline")), 3500); }),
          ]);
        } catch { options.diagnose("structured publication cleanup deadline"); }
        finally { if (timer) clearTimeout(timer); }
      })();
    }
    return closing;
  }
  return { publish, close };
}
