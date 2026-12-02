/** Strict, test-only lifecycle evidence checks; no backend startup on import. */
import { classifyProbeRecord, sessionFingerprint } from "./probe.ts";
import { createHash } from "node:crypto";

function requireEvidence(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
function textBlocks(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((x: any) => x?.type === "text" && typeof x.text === "string").map((x: any) => x.text).join("");
}
function started(input: any) {
  const d = input.receipt?.details;
  requireEvidence(!input.receipt?.isError && d && !d.error && d.status === "started" && d.name === input.name && typeof d.id === "string" && d.id && typeof d.sessionFile === "string" && d.sessionFile.startsWith("/"), "Invalid started receipt");
  requireEvidence(Array.isArray(input.entries) && input.entries[0]?.type === "session" && typeof input.entries[0].id === "string" && input.entries[0].id, "Missing or invalid child session header");
  return { details: d, sessionId: input.entries[0].id };
}
function finalText(entries: any[]): string {
  const assistants = entries.filter(e => e?.type === "message" && e.message?.role === "assistant");
  const last = assistants.at(-1)?.message;
  requireEvidence(last && last.stopReason !== "error" && last.stopReason !== "aborted", "Missing or failed final assistant message");
  return textBlocks(last);
}
function resultAndProbe(input: any, details: any, sessionId: string) {
  const result = input.result, rd = result?.details;
  requireEvidence(typeof input.task === "string" && input.task.trim() && result?.customType === "subagent_result" && !result.isError && rd && !rd.error && !rd.errorMessage && rd.name === input.name && rd.attemptId === details.id && rd.taskDigest === createHash("sha256").update(input.task).digest("hex") && rd.sessionId === sessionId && rd.sessionFile === details.sessionFile && rd.outcome === "complete" && rd.reportedExitCode === 0 && typeof result.content === "string" && result.content.includes(input.marker), "Missing or mismatched non-error result");
  try { classifyProbeRecord(input.probe); } catch (cause) { throw new Error("Malformed direct-root probe", { cause }); }
  const p = input.probe;
  requireEvidence(p.phase === "exit-observed" && p.exitCode === 0 && p.signal === null && p.runId === input.runId && p.cliSha256 === input.cliSha256 && p.attemptId === details.id && p.name === input.name && p.sessionSha256 === sessionFingerprint(details.sessionFile), "Direct-root probe is unknown, nonzero or mismatched");
}
export function assertCompletion(input: any): void {
  const { details, sessionId } = started(input);
  requireEvidence(typeof input.marker === "string" && input.marker.length > 0 && finalText(input.entries) === input.marker, "Final assistant transcript does not match unique marker");
  resultAndProbe(input, details, sessionId);
}
export function assertQuestion(input: any): void {
  const { sessionId } = started(input);
  const q = input.question;
  requireEvidence(typeof input.questionText === "string" && input.questionText && typeof input.reply === "string" && input.reply && input.reply !== input.questionText && q?.customType === "subagent_question" && q.details?.name === input.name && q.details?.sessionId === sessionId && q.details?.question === input.questionText, "Question event mismatch");
  const asks = input.entries.filter((e: any) => e?.type === "message" && e.message?.role === "assistant" && Array.isArray(e.message.content) && e.message.content.some((c: any) => c?.type === "toolCall" && c.name === "ask_question" && c.arguments?.question === input.questionText));
  const replies = input.entries.filter((e: any) => e?.type === "message" && e.message?.role === "user" && textBlocks(e.message) === input.reply);
  requireEvidence(asks.length === 1 && replies.length === 1 && input.entries.indexOf(asks[0]) < input.entries.indexOf(replies[0]), "Question and reply not separately evidenced in transcript");
  requireEvidence(typeof input.result?.content === "string" && input.result.content.includes(input.reply), "Question reply not evidenced in result");
  assertCompletion(input);
}
/** Tool result must belong to a corresponding actual assistant tool call. */
export function assertActiveTools(entries: any[], expected: string[]): void {
  requireEvidence(Array.isArray(expected) && expected.length > 0 && expected.every(x => typeof x === "string") && new Set(expected).size === expected.length, "Invalid expected active tools");
  const results = entries.filter(e => e?.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "integration_active_tools" && !e.message.isError);
  requireEvidence(results.length === 1, "Missing or ambiguous active-tools toolResult");
  const result = results[0].message;
  requireEvidence(typeof result.toolCallId === "string" && entries.some(e => e?.type === "message" && e.message?.role === "assistant" && Array.isArray(e.message.content) && e.message.content.some((c: any) => c?.type === "toolCall" && c.name === "integration_active_tools" && c.id === result.toolCallId)), "Missing correlated active-tools call");
  let observed: unknown;
  try { observed = JSON.parse(textBlocks(result)); } catch (cause) { throw new Error("Invalid active-tools result", { cause }); }
  requireEvidence(Array.isArray(observed) && observed.every(x => typeof x === "string") && new Set(observed).size === observed.length && JSON.stringify([...observed].sort()) === JSON.stringify([...expected].sort()), "Active tools do not match restricted grant");
}
export function assertRestrictedResume(input: any): void {
  const { details } = started(input);
  requireEvidence(typeof input.beforeAllowlist === "string" && input.beforeAllowlist.length > 0 && input.beforeAllowlist === input.afterAllowlist, "Retained restricted allowlist mismatch");
  requireEvidence(details.id !== input.previousAttemptId && details.sessionFile === input.previousSessionFile, "Resume attempt or session mismatch");
  requireEvidence(Number.isSafeInteger(input.boundary) && input.boundary > 0 && input.boundary < input.entries.length && typeof input.oldMarker === "string" && input.oldMarker && input.marker !== input.oldMarker, "Invalid resume boundary or new marker");
  const newEntries = input.entries.slice(input.boundary);
  requireEvidence(finalText(newEntries) === input.marker, "New assistant transcript does not match resumed marker");
  requireEvidence(typeof input.result?.content === "string" && !input.result.content.includes(input.oldMarker), "Result contains old marker instead of new-only summary");
  assertCompletion(input);
}
