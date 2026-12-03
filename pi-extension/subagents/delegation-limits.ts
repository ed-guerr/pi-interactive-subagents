import { constants, openSync, closeSync, readSync, writeFileSync, fsyncSync, renameSync, mkdirSync, rmdirSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";

/** These are managed attempt limits, not operating-system process isolation. */
export interface DelegationPolicy { version: 1; maxActive: number; maxDepth: number; maxTotalLaunches: number }
interface Attempt { session: string; parent: string; attempt: string; depth: number; active: boolean; loadoutHash: string | null }
export interface CheckpointFence { requestId: string; ownerSession: string; ownerAttempt: string | null; targetSession: string; reservationAttempt: string; runtimeAttempt: string; incarnation: string }
interface TreeState { version: 1 | 2; rootSession: string; policy: DelegationPolicy | null; attempts: Attempt[]; fence?: CheckpointFence }
export interface DelegationTree { directory: string; rootSession: string; parentSession: string; depth: number; parentAttempt?: string }
export interface DelegationReservation { tree: DelegationTree; session: string; attempt: string; depth: number }
const MAX_LAUNCHES = 4096;
const MAX_BYTES = 2 * 1024 * 1024;
const NONBLOCK = constants.O_NONBLOCK;
const NOFOLLOW = constants.O_NOFOLLOW;

function sessionPath(path: string): string {
  if (typeof path !== "string" || !isAbsolute(path) || Buffer.byteLength(path) > 4096 || /[\x00-\x1f\x7f]/.test(path)) throw new Error("Invalid delegation session path");
  const absolute = resolve(path), canonical = join(realpathSync(dirname(absolute)), basename(absolute));
  try { const stat = lstatSync(canonical); if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Unsafe delegation session path"); }
  catch (error: any) { if (error?.code !== "ENOENT") throw error; }
  return canonical;
}
function exactKeys(value: any, keys: string[]): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}
function policyOf(value: any): DelegationPolicy {
  if (!exactKeys(value, ["version", "maxActive", "maxDepth", "maxTotalLaunches"]) || value.version !== 1 ||
      ![value.maxActive, value.maxDepth, value.maxTotalLaunches].every((n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= MAX_LAUNCHES)) throw new Error("Invalid delegation policy: expected version 1 and integer limits from 0 to 4096");
  return value;
}
function safeRead(path: string, absent = false, privateFile = false): string | null {
  if (!NONBLOCK || !NOFOLLOW) throw new Error("Safe nonblocking delegation state reads unavailable");
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | NONBLOCK | NOFOLLOW); }
  catch (error: any) { if (absent && error?.code === "ENOENT") return null; throw error; }
  try {
    const s = requireStat(fd);
    if (!s.isFile() || (s.mode & (privateFile ? 0o077 : 0o022)) || s.size > MAX_BYTES || (typeof process.getuid === "function" && s.uid !== process.getuid())) throw new Error(`Unsafe delegation file: ${path}`);
    const data = Buffer.alloc(s.size + 1); let n = 0;
    while (n < data.length) { const count = readSync(fd, data, n, data.length - n, null); if (!count) break; n += count; }
    const after = requireStat(fd);
    if (n !== s.size || after.size !== s.size || after.mtimeMs !== s.mtimeMs || after.ctimeMs !== s.ctimeMs) throw new Error(`Delegation file changed while reading: ${path}`);
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, n));
  } finally { closeSync(fd); }
}
import { fstatSync } from "node:fs";
function requireStat(fd: number) { return fstatSync(fd); }
function parse(raw: string): any { try { return JSON.parse(raw); } catch (cause) { throw new Error("Malformed delegation JSON", { cause }); } }
function readPolicy(cwd: string): DelegationPolicy | null {
  const dir = join(cwd, ".pi");
  try {
    const s = lstatSync(dir);
    if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o022) || (typeof process.getuid === "function" && s.uid !== process.getuid())) {
      try { lstatSync(join(dir, "subagent-limits.json")); }
      catch (error: any) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null; throw error; }
      throw new Error(`Unsafe delegation policy directory: ${dir}`);
    }
  } catch (error: any) { if (error?.code === "ENOENT") return null; throw error; }
  const raw = safeRead(join(dir, "subagent-limits.json"), true);
  return raw === null ? null : policyOf(parse(raw));
}
function directory(path: string): void {
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) || (typeof process.getuid === "function" && s.uid !== process.getuid())) throw new Error(`Unsafe delegation directory: ${path}`);
}
function writeAtomic(path: string, value: unknown): void {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("Delegation state exceeds storage bound");
  const temp = join(dirname(path), `.pending-${randomBytes(16).toString("hex")}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try { writeFileSync(fd, body, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const dirfd = openSync(dirname(path), constants.O_RDONLY | (constants.O_DIRECTORY || 0) | NOFOLLOW);
  try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
}
async function locked<T>(dir: string, callback: () => T): Promise<T> {
  directory(dir); const lock = join(dir, "lock"); const deadline = Date.now() + 2000;
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error(`Delegation lock busy or abandoned: ${lock}; inspect before recovery`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  let primary: unknown;
  try { return callback(); } catch (error) { primary = error; throw error; }
  finally { try { rmdirSync(lock); } catch (error) { if (!primary) throw error; console.error(`Delegation lock cleanup failed: ${lock}`); } }
}
function stateOf(raw: string, root: string): TreeState {
  const v = parse(raw);
  const v1 = v?.version === 1 && exactKeys(v, ["version", "rootSession", "policy", "attempts"]);
  const v2 = v?.version === 2 && exactKeys(v, ["version", "rootSession", "policy", "attempts", "fence"]);
  if ((!v1 && !v2) || v.rootSession !== root || !Array.isArray(v.attempts) || v.attempts.length > MAX_LAUNCHES) throw new Error("Invalid delegation tree state");
  if (v2) {
    const f = v.fence, uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    if (!exactKeys(f, ["requestId", "ownerSession", "ownerAttempt", "targetSession", "reservationAttempt", "runtimeAttempt", "incarnation"]) || typeof f.requestId !== "string" || !uuid.test(f.requestId) || typeof f.incarnation !== "string" || !uuid.test(f.incarnation) || typeof f.ownerSession !== "string" || sessionPath(f.ownerSession) !== f.ownerSession || (f.ownerAttempt !== null && (typeof f.ownerAttempt !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(f.ownerAttempt))) || typeof f.targetSession !== "string" || sessionPath(f.targetSession) !== f.targetSession || typeof f.reservationAttempt !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(f.reservationAttempt) || typeof f.runtimeAttempt !== "string" || !f.runtimeAttempt || f.runtimeAttempt.length > 200 || /[\x00-\x1f]/.test(f.runtimeAttempt)) throw new Error("Invalid checkpoint fence");
  }
  if (v.policy !== null) policyOf(v.policy);
  if (!v.attempts.every((a: any) => exactKeys(a, ["session", "parent", "attempt", "depth", "active", "loadoutHash"]) && typeof a.session === "string" && sessionPath(a.session) === a.session && typeof a.parent === "string" && sessionPath(a.parent) === a.parent && (a.loadoutHash === null || (typeof a.loadoutHash === "string" && /^[a-f0-9]{64}$/.test(a.loadoutHash))) && typeof a.attempt === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(a.attempt) && Number.isSafeInteger(a.depth) && a.depth > 0 && a.depth <= MAX_LAUNCHES && typeof a.active === "boolean")) throw new Error("Invalid delegation attempt state");
  if (!v.policy && v.attempts.length) throw new Error("Unconfigured tree contains attempts");
  if (new Set(v.attempts.map((a: Attempt) => a.attempt)).size !== v.attempts.length) throw new Error("Duplicate delegation attempt");
  if (v.policy && (v.attempts.length > v.policy.maxTotalLaunches || v.attempts.filter((a: Attempt) => a.active).length > v.policy.maxActive || v.attempts.some((a: Attempt) => a.depth > v.policy.maxDepth))) throw new Error("Delegation state exceeds pinned policy");
  const active = v.attempts.filter((a: Attempt) => a.active).map((a: Attempt) => a.session);
  if (new Set(active).size !== active.length) throw new Error("Duplicate active delegation session");
  for (const a of v.attempts as Attempt[]) {
    if (a.depth === 1 ? a.parent !== root : !v.attempts.some((p: Attempt) => p.session === a.parent && p.depth === a.depth - 1)) throw new Error("Invalid delegation ancestry");
    if (v.attempts.some((p: Attempt) => p.session === a.session && (p.parent !== a.parent || p.depth !== a.depth))) throw new Error("Conflicting delegation session identity");
  }
  if (v2) {
    const f = v.fence as CheckpointFence;
    const target = (v.attempts as Attempt[]).find(a => a.session === f.targetSession && a.attempt === f.reservationAttempt && a.parent === f.ownerSession);
    if (!v.policy || !target || (f.ownerSession === root
      ? f.ownerAttempt !== null || target.depth !== 1
      : f.ownerAttempt === null || !(v.attempts as Attempt[]).some(a => a.session === f.ownerSession && a.attempt === f.ownerAttempt && a.depth + 1 === target.depth))) throw new Error("Invalid checkpoint fence ancestry");
  }
  return v;
}
function readState(tree: DelegationTree): TreeState {
  const anchorRaw = safeRead(`${tree.rootSession}.delegation-anchor.json`, false, true);
  const anchor = parse(anchorRaw!);
  if (!exactKeys(anchor, ["version", "rootSession"]) || anchor.version !== 1 || anchor.rootSession !== tree.rootSession) throw new Error("Invalid delegation anchor");
  const raw = safeRead(join(tree.directory, "state.json"), false, true);
  if (raw === null) throw new Error("Missing delegation state; inspect retained tree");
  return stateOf(raw, tree.rootSession);
}
/** Open the session-pinned tree. A managed child must present its inherited grant. */
export async function openDelegationTree(input: { cwd: string; sessionFile: string; inherited?: string | null; legacyChild?: boolean }): Promise<DelegationTree | null> {
  const parent = sessionPath(input.sessionFile);
  if (input.inherited) {
    const grant = parse(input.inherited);
    if (!exactKeys(grant, ["version", "directory", "rootSession", "session", "depth", "attempt"]) || grant.version !== 1 || grant.session !== parent || typeof grant.directory !== "string" || typeof grant.rootSession !== "string" || typeof grant.attempt !== "string" || !Number.isSafeInteger(grant.depth) || grant.depth < 1) throw new Error("Invalid inherited delegation grant");
    const root = sessionPath(grant.rootSession);
    if (grant.directory !== `${root}.delegation-tree`) throw new Error("Cross-root delegation grant");
    const tree = { directory: grant.directory, rootSession: root, parentSession: parent, depth: grant.depth, parentAttempt: grant.attempt };
    await locked(tree.directory, () => { const state = readState(tree); const record = state.attempts.find(a => a.session === parent && a.depth === tree.depth && a.attempt === grant.attempt && a.active); if (!state.policy || !record || !record.loadoutHash) throw new Error("Missing inherited delegation state"); verifyLoadout(parent, record.loadoutHash, input.inherited!); });
    return tree;
  }
  if (safeRead(`${parent}.delegation-grant.json`, true) !== null) throw new Error("Managed delegation grant was not inherited; refusing an independent root");
  // Discovery accepts safely owned legacy loadouts (often 0644); managed
  // authentication still requires private files and verifies the saved hash.
  const retained = safeRead(`${parent}.loadout.json`, true);
  if (retained !== null) {
    const loadout = parse(retained);
    if (!loadout || typeof loadout !== "object" || Array.isArray(loadout)) throw new Error("Invalid retained loadout; refusing an independent root");
    if (Object.hasOwn(loadout, "delegation")) throw new Error("Managed delegation grant missing; refusing an independent root");
  }
  const dir = `${parent}.delegation-tree`, anchor = `${parent}.delegation-anchor.json`;
  let created = false;
  let initialPolicy: DelegationPolicy | null = null;
  const anchorRaw = safeRead(anchor, true, true);
  if (anchorRaw === null) {
    try { lstatSync(dir); throw new Error("Delegation anchor missing; inspect retained tree"); }
    catch (error: any) { if (error?.code !== "ENOENT") throw error; }
    initialPolicy = input.legacyChild ? null : readPolicy(input.cwd);
    const fd = openSync(anchor, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify({ version: 1, rootSession: parent }), "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
    const parentFd = openSync(dirname(parent), constants.O_RDONLY | (constants.O_DIRECTORY || 0) | NOFOLLOW);
    try { fsyncSync(parentFd); } finally { closeSync(parentFd); }
    mkdirSync(dir, { mode: 0o700 }); created = true;
  } else {
    const record = parse(anchorRaw);
    if (!exactKeys(record, ["version", "rootSession"]) || record.version !== 1 || record.rootSession !== parent) throw new Error("Invalid delegation anchor");
  }
  const tree = { directory: dir, rootSession: parent, parentSession: parent, depth: 0 };
  return locked(dir, () => {
    const statePath = join(dir, "state.json"); const existing = safeRead(statePath, true, true);
    if (existing !== null) return stateOf(existing, parent).policy ? tree : null;
    if (!created) throw new Error("Missing delegation state; inspect retained tree");
    writeAtomic(statePath, { version: 1, rootSession: parent, policy: initialPolicy, attempts: [] });
    return initialPolicy ? tree : null;
  });
}
/** Open only an existing authenticated tree; unlike root discovery, never creates artifacts. */
export async function openExistingDelegationTree(input: { sessionFile: string; inherited?: string | null }): Promise<DelegationTree> {
  const parent = sessionPath(input.sessionFile);
  if (input.inherited) {
    const grant = parse(input.inherited);
    if (!exactKeys(grant, ["version", "directory", "rootSession", "session", "depth", "attempt"]) || grant.version !== 1 || grant.session !== parent || typeof grant.rootSession !== "string" || typeof grant.directory !== "string" || typeof grant.attempt !== "string" || !Number.isSafeInteger(grant.depth) || grant.depth < 1) throw new Error("Invalid inherited delegation grant");
    const root = sessionPath(grant.rootSession);
    if (grant.directory !== `${root}.delegation-tree`) throw new Error("Cross-root delegation grant");
    const tree: DelegationTree = { directory: grant.directory, rootSession: root, parentSession: parent, depth: grant.depth, parentAttempt: grant.attempt };
    await locked(tree.directory, () => { const state = readState(tree); checkParent(tree, state); const a = state.attempts.find(a => a.session === parent && a.attempt === grant.attempt && a.depth === grant.depth && a.active); if (!a?.loadoutHash) throw new Error("Missing inherited delegation state"); verifyLoadout(parent, a.loadoutHash, input.inherited!); });
    return tree;
  }
  if (safeRead(`${parent}.delegation-grant.json`, true) !== null) throw new Error("Managed delegation grant was not inherited");
  const tree: DelegationTree = { directory: `${parent}.delegation-tree`, rootSession: parent, parentSession: parent, depth: 0 };
  await locked(tree.directory, () => { const state = readState(tree); checkParent(tree, state); if (!state.policy) throw new Error("Delegation policy missing"); });
  return tree;
}
function checkParent(tree: DelegationTree, state: TreeState): void {
  if (tree.depth === 0) {
    if (tree.parentSession !== tree.rootSession || tree.parentAttempt !== undefined) throw new Error("Invalid delegation root identity");
  } else if (!state.attempts.some(a => a.session === tree.parentSession && a.attempt === tree.parentAttempt && a.depth === tree.depth && a.active && a.loadoutHash)) {
    throw new Error("Delegation parent attempt is no longer active");
  }
}
export async function reserveDelegation(tree: DelegationTree, input: { childSession: string; attempt: string; depth: number }): Promise<DelegationReservation> {
  const session = sessionPath(input.childSession);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.attempt) || input.depth !== tree.depth + 1) throw new Error("Invalid delegation attempt or depth");
  return locked(tree.directory, () => {
    const state = readState(tree), policy = state.policy;
    if (!policy) throw new Error("Delegation policy missing");
    checkParent(tree, state);
    if (state.fence) throw new Error("Managed delegation tree is checkpoint fenced; inspect before recovery");
    if (input.depth > policy.maxDepth) throw new Error("Delegation depth limit reached");
    if (state.attempts.filter(a => a.active).length >= policy.maxActive) throw new Error("Delegation active limit reached");
    if (state.attempts.length >= policy.maxTotalLaunches) throw new Error("Delegation total launch limit reached");
    if (state.attempts.some(a => a.attempt === input.attempt || (a.active && a.session === session))) throw new Error("Delegation attempt or session already active");
    state.attempts.push({ session, parent: tree.parentSession, attempt: input.attempt, depth: input.depth, active: true, loadoutHash: null });
    writeAtomic(join(tree.directory, "state.json"), state);
    return { tree, session, attempt: input.attempt, depth: input.depth };
  });
}
export async function finishDelegation(reservation: DelegationReservation): Promise<void> {
  await locked(reservation.tree.directory, () => {
    const state = readState(reservation.tree), attempt = state.attempts.find(a => a.attempt === reservation.attempt && a.session === reservation.session && a.depth === reservation.depth);
    if (!attempt) throw new Error("Missing delegation attempt; completion uncertain");
    if (!attempt.active) return;
    attempt.active = false; writeAtomic(join(reservation.tree.directory, "state.json"), state);
  });
}
/** Atomically fence new managed admissions while retaining all existing attempts. */
export async function fenceDelegationTree(tree: DelegationTree, fence: CheckpointFence, stillOwned: () => boolean): Promise<void> {
  await locked(tree.directory, () => {
    const state = readState(tree);
    checkParent(tree, state);
    if (!state.policy || state.fence) throw new Error("Delegation tree unavailable or already checkpoint fenced");
    if (fence.ownerSession !== tree.parentSession || fence.ownerAttempt !== (tree.parentAttempt ?? null) || !state.attempts.some(a => a.active && a.parent === tree.parentSession && a.session === fence.targetSession && a.attempt === fence.reservationAttempt && a.depth === tree.depth + 1) || !stillOwned()) throw new Error("Checkpoint target ownership changed");
    const next = { ...state, version: 2 as const, fence };
    // Validate the exact persisted form before making the fence visible.
    stateOf(JSON.stringify(next), tree.rootSession);
    writeAtomic(join(tree.directory, "state.json"), next);
  });
}

/** No active managed attempts is not proof of parent, OS, or workspace settlement. */
export async function checkpointTreeSnapshot(tree: DelegationTree, requestId: string): Promise<{ fence: CheckpointFence; activeManagedAttempts: number; drained: boolean }> {
  return locked(tree.directory, () => {
    const state = readState(tree), f = state.fence;
    if (!f || f.requestId !== requestId || f.ownerSession !== tree.parentSession || f.ownerAttempt !== (tree.parentAttempt ?? null)) throw new Error("Checkpoint request not found for this tree owner");
    const activeManagedAttempts = state.attempts.filter(a => a.active).length;
    return { fence: f, activeManagedAttempts, drained: activeManagedAttempts === 0 };
  });
}

/** Refund only an exact attempt known not to have reached a mutating backend call. */
export async function unwindDelegation(reservation: DelegationReservation): Promise<void> {
  await locked(reservation.tree.directory, () => {
    const state = readState(reservation.tree);
    const index = state.attempts.findIndex(a => a.attempt === reservation.attempt && a.session === reservation.session && a.depth === reservation.depth && a.parent === reservation.tree.parentSession);
    if (index < 0 || !state.attempts[index].active) throw new Error("Delegation reservation no longer matches; inspect tree before recovery");
    const prior = state.attempts.slice(0, index).reverse().find(a => a.session === reservation.session);
    if (prior) {
      if (!prior.loadoutHash) throw new Error("Prior delegation loadout missing; inspect tree before recovery");
      const oldGrant = JSON.stringify({ version: 1, directory: reservation.tree.directory, rootSession: reservation.tree.rootSession, session: reservation.session, depth: prior.depth, attempt: prior.attempt });
      const current = safeRead(`${reservation.session}.delegation-grant.json`, false, true);
      if (current !== encodeDelegationGrant(reservation) && current !== oldGrant) throw new Error("Delegation grant changed; inspect tree before recovery");
      const raw = safeRead(`${reservation.session}.loadout.json`, false, true);
      if (raw === null || hash(raw) !== prior.loadoutHash) throw new Error("Prior delegation loadout changed; inspect tree before recovery");
      if (current !== oldGrant) writeAtomic(`${reservation.session}.delegation-grant.json`, JSON.parse(oldGrant));
    }
    state.attempts.splice(index, 1);
    writeAtomic(join(reservation.tree.directory, "state.json"), state);
  });
}
export function encodeDelegationGrant(reservation: DelegationReservation): string {
  return JSON.stringify({ version: 1, directory: reservation.tree.directory, rootSession: reservation.tree.rootSession, session: reservation.session, depth: reservation.depth, attempt: reservation.attempt });
}
function hash(raw: string): string { return createHash("sha256").update(raw).digest("hex"); }
/** Never resume a managed session through an unconfigured or unrelated tree. */
export function assertUnmanagedResume(session: string, loadout: unknown, cwd?: string, hasParentSession = true): void {
  if (safeRead(`${sessionPath(session)}.delegation-grant.json`, true) !== null || (loadout && typeof loadout === "object" && Object.hasOwn(loadout, "delegation"))) throw new Error("Managed delegation resume requires its original tree grant");
  if (!hasParentSession && cwd && readPolicy(cwd)) throw new Error("Delegation policy requires a persistent parent session");
}
function verifyLoadout(session: string, expected: string, grant: string): string {
  const raw = safeRead(`${session}.loadout.json`, false, true), saved = safeRead(`${session}.delegation-grant.json`, false, true);
  if (raw === null || saved === null || hash(raw) !== expected || saved !== grant) throw new Error("Missing or altered delegation grant/loadout");
  return raw;
}
/** Persist the exact resolved sandbox and inherited grant before dispatch. */
export async function bindDelegation(reservation: DelegationReservation, loadout: object): Promise<string> {
  const pinned = { ...loadout, delegation: { version: 1, rootSession: reservation.tree.rootSession, session: reservation.session } };
  const raw = JSON.stringify(pinned), grant = encodeDelegationGrant(reservation);
  await locked(reservation.tree.directory, () => {
    const state = readState(reservation.tree), a = state.attempts.find(a => a.attempt === reservation.attempt && a.session === reservation.session && a.active);
    if (!a || a.parent !== reservation.tree.parentSession) throw new Error("Missing delegation reservation");
    if (safeRead(`${reservation.session}.loadout.json`, true) !== null || safeRead(`${reservation.session}.delegation-grant.json`, true) !== null) throw new Error("Delegation session artifacts already exist");
    writeAtomic(`${reservation.session}.loadout.json`, pinned);
    writeAtomic(`${reservation.session}.delegation-grant.json`, JSON.parse(grant));
    a.loadoutHash = hash(raw); writeAtomic(join(reservation.tree.directory, "state.json"), state);
  });
  return grant;
}
/** Verify the previous exact loadout and owner before reserving a resume. */
export async function reserveResume(tree: DelegationTree, session: string, attempt: string, guard?: (loadout: any) => void): Promise<{ reservation: DelegationReservation; loadout: any; grant: string }> {
  session = sessionPath(session);
  return locked(tree.directory, () => {
    const state = readState(tree), policy = state.policy;
    if (!policy) throw new Error("Delegation policy missing");
    checkParent(tree, state);
    if (state.fence) throw new Error("Managed delegation tree is checkpoint fenced; inspect before recovery");
    const prior = [...state.attempts].reverse().find(a => a.session === session && a.parent === tree.parentSession && a.depth === tree.depth + 1);
    if (!prior || !prior.loadoutHash) throw new Error("Missing delegation resume grant");
    const oldGrant = JSON.stringify({ version: 1, directory: tree.directory, rootSession: tree.rootSession, session, depth: prior.depth, attempt: prior.attempt });
    const raw = verifyLoadout(session, prior.loadoutHash, oldGrant);
    const loadout = parse(raw);
    // Synchronous only: the authenticated snapshot is guarded under the same
    // lock, before any reservation or grant mutation.
    guard?.(loadout);
    if (state.attempts.some(a => a.active && a.session === session)) throw new Error("Delegation session already active or uncertain");
    if (state.attempts.filter(a => a.active).length >= policy.maxActive) throw new Error("Delegation active limit reached");
    if (state.attempts.length >= policy.maxTotalLaunches) throw new Error("Delegation total launch limit reached");
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(attempt) || state.attempts.some(a => a.attempt === attempt)) throw new Error("Invalid delegation attempt");
    const reservation = { tree, session, attempt, depth: prior.depth };
    const grant = encodeDelegationGrant(reservation);
    state.attempts.push({ session, parent: tree.parentSession, attempt, depth: prior.depth, active: true, loadoutHash: prior.loadoutHash });
    try {
      // Reserve first: a partial grant update must never leave an unaccounted resume.
      writeAtomic(join(tree.directory, "state.json"), state);
      writeAtomic(`${session}.delegation-grant.json`, JSON.parse(grant));
    } catch (cause) {
      throw new Error(`Resume reservation persistence uncertain for ${session}; inspect retained tree and grant before recovery`, { cause });
    }
    return { reservation, loadout, grant };
  });
}
