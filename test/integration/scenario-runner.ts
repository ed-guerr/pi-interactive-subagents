/** Test-only scenario building blocks. No backend operations occur on import. */
import { lstatSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ProbeLaunchGate, readProbe, type PreparedProbe, type ProbeIdentity } from "./probe.ts";
import { assertCompletion, assertQuestion, assertRestrictedResume, assertActiveTools } from "./scenarios.ts";

type Host = { invoke(name: string, params: unknown): Promise<any>; mailbox: { waitFor(match: any, timeout: number, signal?: AbortSignal): Promise<any> }; fault(): Error | undefined };
type Attempt = { receipt: any; identity: ProbeIdentity; task: string };
function remaining(deadline: number): number {
  const time = deadline - Date.now();
  if (time <= 0) throw new Error("Scenario deadline exceeded; preserve context and artifacts");
  return time;
}
function deadlineFor(timeout: number): number {
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483_647) throw new Error("Scenario timeout must be finite and positive");
  return Date.now() + timeout;
}
async function tick(deadline: number): Promise<void> { await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining(deadline)))); }
async function bounded<T>(promise: Promise<T>, timeout: number): Promise<T> {
  const deadline = deadlineFor(timeout);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Tool deadline exceeded; delivery may have occurred")), remaining(deadline)); })]); }
  finally { if (timer) clearTimeout(timer); }
}
/** Complete JSONL records only; an unfinished trailing record is still in progress. */
export async function waitForSession(path: string, timeout: number): Promise<any[]> {
  const deadline = deadlineFor(timeout);
  for (;;) {
    let raw: string;
    try { raw = readFileSync(path, "utf8"); }
    catch (error: any) { if (error?.code !== "ENOENT") throw new Error("Unable to read child session", { cause: error }); await tick(deadline); continue; }
    if (!raw.endsWith("\n")) { await tick(deadline); continue; }
    const lines = raw.split("\n").filter(line => line.trim());
    if (!lines.length) { await tick(deadline); continue; }
    let entries: any[];
    try { entries = lines.map(line => JSON.parse(line)); } catch (cause) { throw new Error("Malformed complete child session record", { cause }); }
    if (entries[0]?.type !== "session" || typeof entries[0].id !== "string" || !entries[0].id) throw new Error("Invalid child session header");
    return entries;
  }
}
/** Reserve before delivery; exceptions or ambiguous receipts permanently block this gate. */
export async function invokeStarted(host: Host, gate: ProbeLaunchGate, operation: "subagent" | "subagent_message", params: { name: string; [key: string]: unknown }, timeout: number): Promise<Attempt> {
  deadlineFor(timeout);
  const task = operation === "subagent" ? params.task : params.message;
  gate.reserve(operation, params.name, task);
  let receipt;
  try { receipt = await bounded(host.invoke(operation, params), timeout); }
  catch (cause) { gate.deliveryFailed(); throw new Error("Launch delivery uncertain; preserve artifacts and do not retry", { cause }); }
  const identity = gate.bindReceipt(receipt);
  return { receipt, identity, task: task as string };
}
/** Used for an already-running question attempt, not as a resume receipt. */
export async function replyToQuestion(host: Host, gate: ProbeLaunchGate, attempt: Attempt, reply: string, timeout: number): Promise<any> {
  try {
    deadlineFor(timeout);
    const result = await bounded(host.invoke("subagent_message", { name: attempt.identity.name, message: reply }), timeout);
    if (result?.isError || result?.details?.error || result?.details?.status !== "steered" || result.details.name !== attempt.identity.name || result.details.id !== attempt.identity.attemptId) throw new Error("Unexpected or failed question reply receipt");
    return result;
  } catch (cause) { gate.block(); throw new Error("Question reply outcome uncertain; preserve context", { cause }); }
}
export async function waitForQuestion(host: Host, gate: ProbeLaunchGate, attempt: Attempt, questionText: string, timeout: number): Promise<any> {
  try {
    const deadline = deadlineFor(timeout);
    const entries = await waitForSession(attempt.identity.sessionPath, remaining(deadline));
    const event = await host.mailbox.waitFor({ customType: "subagent_question", name: attempt.identity.name, sessionId: entries[0].id }, remaining(deadline));
    if (event.details?.question !== questionText) throw new Error("Question content mismatch; preserve context");
    return event;
  } catch (cause) { gate.block(); throw new Error("Question outcome uncertain; preserve context", { cause }); }
}
async function waitProbe(probe: PreparedProbe, identity: ProbeIdentity, deadline: number): Promise<any> {
  for (;;) {
    let record: any;
    try { record = readProbe(probe, identity); }
    catch (error: any) { if (error?.cause?.code !== "ENOENT") throw error; await tick(deadline); continue; }
    if (record.phase === "spawn-error" || record.phase === "unknown") throw new Error("Direct-root outcome uncertain; retain artifacts");
    if (record.phase === "exit-observed") {
      try { lstatSync(join(probe.runDir, "active.lock")); }
      catch (error: any) { if (error?.code === "ENOENT") return record; throw error; }
    }
    await tick(deadline);
  }
}
/** Finish only after correlated result, complete transcript and direct-root exit. */
export async function finishStarted(host: Host, gate: ProbeLaunchGate, probe: PreparedProbe, attempt: Attempt, marker: string, timeout: number): Promise<any> {
  const deadline = deadlineFor(timeout);
  try {
    const initial = await waitForSession(attempt.identity.sessionPath, remaining(deadline));
    const result = await host.mailbox.waitFor({ customType: "subagent_result", name: attempt.identity.name, sessionId: initial[0].id, attemptId: attempt.identity.attemptId, taskDigest: createHash("sha256").update(attempt.task).digest("hex") }, remaining(deadline));
    const root = await waitProbe(probe, attempt.identity, deadline);
    const entries = await waitForSession(attempt.identity.sessionPath, remaining(deadline));
    if (host.fault()) throw new Error("Host capture fault; outcome uncertain");
    assertCompletion({ receipt: attempt.receipt, entries, result, probe: root, marker, name: attempt.identity.name, task: attempt.task, runId: probe.runId, cliSha256: probe.cliSha256 });
    gate.reconcile(probe);
    return { entries, result, probe: root };
  } catch (cause) { gate.block(); throw new Error("Scenario did not complete safely; retain context and artifacts", { cause }); }
}

type ScenarioContext = { host: Host; gate: ProbeLaunchGate; probe: PreparedProbe; timeout: number };
export async function completionScenario(ctx: ScenarioContext, params: { name: string; agent: string; task: string }, marker: string) {
  const deadline = deadlineFor(ctx.timeout);
  const attempt = await invokeStarted(ctx.host, ctx.gate, "subagent", params, remaining(deadline));
  const evidence = await finishStarted(ctx.host, ctx.gate, ctx.probe, attempt, marker, remaining(deadline));
  return { attempt, ...evidence };
}
export async function questionScenario(ctx: ScenarioContext, params: { name: string; agent: string; task: string }, questionText: string, reply: string, marker: string) {
  const deadline = deadlineFor(ctx.timeout);
  try {
    const attempt = await invokeStarted(ctx.host, ctx.gate, "subagent", params, remaining(deadline));
    const question = await waitForQuestion(ctx.host, ctx.gate, attempt, questionText, remaining(deadline));
    await replyToQuestion(ctx.host, ctx.gate, attempt, reply, remaining(deadline));
    const evidence = await finishStarted(ctx.host, ctx.gate, ctx.probe, attempt, marker, remaining(deadline));
    assertQuestion({ ...evidence, receipt: attempt.receipt, name: params.name, task: attempt.task, marker, question, questionText, reply, runId: ctx.probe.runId, cliSha256: ctx.probe.cliSha256 });
    return { attempt, question, ...evidence };
  } catch (cause) { ctx.gate.block(); throw new Error("Question scenario failed; retain evidence", { cause }); }
}
function readAllowlist(session: string): string {
  let parsed: any;
  try { parsed = JSON.parse(readFileSync(`${session}.loadout.json`, "utf8")); }
  catch (cause) { throw new Error("Retained loadout is unavailable or corrupt", { cause }); }
  if (typeof parsed?.toolAllowlist !== "string" || !parsed.toolAllowlist) throw new Error("Restricted retained allowlist missing");
  return parsed.toolAllowlist;
}
export async function restrictedResumeScenario(ctx: ScenarioContext, params: { name: string; agent: string; task: string }, followUp: string, oldMarker: string, newMarker: string, expectedTools: string[]) {
  const deadline = deadlineFor(ctx.timeout);
  try {
    const first = await invokeStarted(ctx.host, ctx.gate, "subagent", params, remaining(deadline));
    const initial = await finishStarted(ctx.host, ctx.gate, ctx.probe, first, oldMarker, remaining(deadline));
    const allowlist = readAllowlist(first.identity.sessionPath);
    if (!allowlist.split(",").includes("integration_active_tools")) throw new Error("Fixture tool is not explicitly allowed");
    assertActiveTools(initial.entries, expectedTools);
    const boundary = initial.entries.length;
    const second = await invokeStarted(ctx.host, ctx.gate, "subagent_message", { name: params.name, message: followUp }, remaining(deadline));
    const resumed = await finishStarted(ctx.host, ctx.gate, ctx.probe, second, newMarker, remaining(deadline));
    assertActiveTools(resumed.entries.slice(boundary), expectedTools);
    assertRestrictedResume({ ...resumed, receipt: second.receipt, name: params.name, task: second.task, marker: newMarker, oldMarker, boundary, previousAttemptId: first.identity.attemptId, previousSessionFile: first.identity.sessionPath, beforeAllowlist: allowlist, afterAllowlist: readAllowlist(first.identity.sessionPath), runId: ctx.probe.runId, cliSha256: ctx.probe.cliSha256 });
    return { first, initial, second, resumed };
  } catch (cause) { ctx.gate.block(); throw new Error("Restricted resume scenario failed; retain evidence", { cause }); }
}
