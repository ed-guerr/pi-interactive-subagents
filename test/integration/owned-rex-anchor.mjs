// Controlled, test-only post-exec anchor. Importing this module has no side effects.
import { createHash } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, lstatSync, readSync, readFileSync, realpathSync, statSync, writeFileSync, linkSync, watch } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const keys = (o, names) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join(',') === names.slice().sort().join(',');
const hash = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const safePath = p => typeof p === 'string' && isAbsolute(p) && !/[\x00-\x1f\x7f]/.test(p);
function directory(p) {
  if (!safePath(p) || realpathSync(p) !== p) throw new Error('invalid canonical directory');
  const s = lstatSync(p);
  if (!s.isDirectory() || (s.mode & 0o7777) !== 0o700 || (process.getuid && s.uid !== process.getuid())) throw new Error('invalid private directory');
}
const contextual = (operation, role, cause) => Object.assign(new Error(`${operation} ${role} failed`, { cause }), { operation, role });
// The optional operations are a narrow fault-injection seam, not an identity bypass.
export function readPacket(p, role, io = {}) {
  let fd;
  try { fd = (io.open || openSync)(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (cause) {
    if (role === 'release' && cause?.code === 'ENOENT') return null;
    throw contextual('open', role, cause);
  }
  let value, failure;
  try {
    const s = (io.fstat || fstatSync)(fd);
    if (!s.isFile() || (s.mode & 0o7777) !== 0o600 || (process.getuid && s.uid !== process.getuid()) || s.size > 4096 || s.size < 1) throw new Error('invalid packet file');
    const bytes = Buffer.alloc(s.size + 1); let used = 0;
    while (used < bytes.length) { const n = (io.read || readSync)(fd, bytes, used, bytes.length - used, null); if (!n) break; used += n; }
    if (used !== s.size) throw new Error('packet size changed');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used));
    value = { value: JSON.parse(text), stat: s };
  } catch (cause) { failure = contextual('read', role, cause); }
  try { (io.close || closeSync)(fd); } catch (cause) {
    const secondary = contextual('close', role, cause);
    failure = failure ? new AggregateError([failure, secondary], 'packet read and close failed') : secondary;
  }
  if (failure) throw failure;
  return value;
}
export function validateConfig(c) {
  if (!keys(c, ['version', 'runId', 'nonce', 'nodePath', 'nodeSha256', 'runnerSha256', 'privateBin', 'home', 'cwd', 'lifetimeMs']) || c.version !== 1 || typeof c.runId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(c.runId) || typeof c.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(c.nonce) || !safePath(c.nodePath) || !digest(c.nodeSha256) || !digest(c.runnerSha256) || !Number.isSafeInteger(c.lifetimeMs) || c.lifetimeMs < 1000 || c.lifetimeMs > 120000) throw new Error('invalid anchor config');
  for (const p of [c.privateBin, c.home, c.cwd]) directory(p);
  if (c.privateBin.includes(':')) throw new Error('invalid private PATH');
  return c;
}
export function validateProducer(p, c, pid) {
  if (!keys(p, ['version', 'phase', 'runId', 'nonce', 'pid', 'mode', 'nodePath', 'nodeSha256', 'runnerSha256']) || p.version !== 1 || p.phase !== 'before-exec' || p.mode !== 'node' || p.runId !== c.runId || p.nonce !== c.nonce || p.pid !== pid || p.nodePath !== c.nodePath || p.nodeSha256 !== c.nodeSha256 || p.runnerSha256 !== c.runnerSha256) throw new Error('producer identity mismatch');
}
export function validateRelease(p, c, pid) {
  if (!keys(p, ['version', 'runId', 'nonce', 'pid']) || p.version !== 1 || p.runId !== c.runId || p.nonce !== c.nonce || p.pid !== pid) throw new Error('release identity mismatch');
}
export async function runAnchor(configPath, io = {}) {
  if (!safePath(configPath) || configPath !== join(dirname(configPath), 'anchor-config.json')) throw new Error('invalid config path');
  const state = dirname(configPath);
  try { directory(state); } catch (e) { throw contextual('inspect', 'state', e); }
  const saved = readPacket(configPath, 'config', io.packet);
  let c;
  try { c = validateConfig(saved.value); } catch (e) { throw contextual('validate', 'config', e); }
  const runner = fileURLToPath(new URL('./routing-runner.mjs', import.meta.url));
  try {
    if (realpathSync(c.nodePath) !== c.nodePath || !statSync(c.nodePath).isFile() || process.execPath !== c.nodePath || hash(c.nodePath) !== c.nodeSha256 || hash(runner) !== c.runnerSha256) throw new Error('node or runner pin mismatch');
  } catch (e) { throw contextual('validate', 'pins', e); }
  const block = process.env.REX_BLOCK;
  try {
    if (realpathSync(process.cwd()) !== c.cwd || process.cwd() !== c.cwd || process.env.PATH?.split(':')[0] !== c.privateBin || process.env.HOME !== c.home) throw new Error('anchor environment mismatch');
    if (typeof block !== 'string' || !block.length || Buffer.byteLength(block) > 512 || /[\x00-\x1f\x7f]/.test(block)) throw new Error('invalid Rex block');
  } catch (e) { throw contextual('validate', 'environment', e); }
  const producer = readPacket(join(state, 'node-producer.json'), 'producer', io.packet), temporary = readPacket(join(state, 'node-producer.tmp'), 'producer-temporary', io.packet);
  try {
    if (producer.stat.dev !== temporary.stat.dev || producer.stat.ino !== temporary.stat.ino || producer.stat.nlink !== 2 || temporary.stat.nlink !== 2) throw new Error('producer links mismatch');
    validateProducer(producer.value, c, process.pid); validateProducer(temporary.value, c, process.pid);
  } catch (e) { throw contextual('validate', 'producer', e); }
  return new Promise((resolve, reject) => {
    let watcher, timer, done = false;
    function finish(error, code) {
      if (done) return; done = true;
      let cleanupError;
      try { if (watcher) watcher.close(); } catch (e) { cleanupError = contextual('close', 'watcher', e); }
      try { if (timer !== undefined) (io.clearTimeout || clearTimeout)(timer); } catch (e) { const next = contextual('clear', 'timer', e); cleanupError = cleanupError ? new AggregateError([cleanupError, next], 'cleanup failed') : next; }
      if (error || cleanupError) reject(error && cleanupError ? new AggregateError([error, cleanupError], 'anchor fault and cleanup failed') : error || cleanupError);
      else resolve(code);
    }
    function inspect() {
      if (done) return;
      try {
        try { directory(state); } catch (e) { throw contextual('inspect', 'state', e); }
        const p = readPacket(join(state, 'anchor-release.json'), 'release', io.packet);
        if (p) { try { validateRelease(p.value, c, process.pid); } catch (e) { throw contextual('validate', 'release', e); } finish(null, 0); }
      } catch (e) { finish(e); }
    }
    try {
      try { watcher = (io.watch || watch)(state, inspect); } catch (e) { throw contextual('create', 'watcher', e); }
      watcher.on('error', e => finish(contextual('watch', 'release', e))); watcher.on('close', () => { if (!done) finish(contextual('close', 'watcher', new Error('unexpected close'))); });
      try { timer = (io.setTimeout || setTimeout)(() => finish(null, 2), c.lifetimeMs); } catch (e) { throw contextual('create', 'timer', e); }
      const ready = { version: 1, runId: c.runId, nonce: c.nonce, pid: process.pid, nodePath: c.nodePath, nodeSha256: c.nodeSha256, runnerSha256: c.runnerSha256, cwd: c.cwd, privatePathFirst: true, homeMatches: true, rexBlock: block };
      const tmp = join(state, 'anchor-ready.tmp');
      try {
        writeFileSync(tmp, JSON.stringify(ready), { flag: 'wx', mode: 0o600 });
        const s = lstatSync(tmp);
        if (!s.isFile() || (s.mode & 0o7777) !== 0o600 || (process.getuid && s.uid !== process.getuid())) throw new Error('ready temporary invalid');
        linkSync(tmp, join(state, 'anchor-ready.json'));
      } catch (e) { throw contextual('publish', 'ready', e); }
      inspect();
    } catch (e) { finish(e); }
  });
}
function safeDiagnostic(error) {
  const parts = [];
  function visit(e, depth) {
    if (!e || depth > 4 || parts.length >= 8) return;
    if (e instanceof AggregateError) { for (const child of e.errors) visit(child, depth + 1); return; }
    const operation = ['open', 'read', 'close', 'inspect', 'create', 'watch', 'clear', 'validate', 'publish'].includes(e.operation) ? e.operation : 'validate';
    const role = ['config', 'producer', 'producer-temporary', 'release', 'state', 'watcher', 'timer', 'pins', 'environment', 'ready'].includes(e.role) ? e.role : 'anchor';
    const code = typeof e.cause?.code === 'string' && /^E[A-Z0-9]{1,15}$/.test(e.cause.code) ? `:${e.cause.code}` : '';
    parts.push(`${operation}/${role}${code}`);
  }
  visit(error, 0); return parts.join(',') || 'validate/anchor';
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) { console.error('Anchor failed: invalid invocation; retain artifacts'); process.exitCode = 1; }
  else runAnchor(process.argv[2]).then(code => { process.exitCode = code; }, error => { console.error(`Anchor failed: ${safeDiagnostic(error)}; retain artifacts`); process.exitCode = 1; });
}
