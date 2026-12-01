// Generated wrappers invoke this runner; importing it does not start a client.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, lstatSync, writeFileSync, linkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function main() {
  const config = JSON.parse(Buffer.from(process.argv[3], 'base64').toString());
  if (!config || config.version !== 1) throw new Error('Invalid or unsupported routing configuration version');
  const digest = p => createHash('sha256').update(readFileSync(p)).digest('hex');
  for (const [p, h] of [[config.nodePath, config.nodeSha256], [config.clientPath, config.clientSha256], [config.runner, config.runnerSha256], [config.bashPath, config.bashSha256], [config.shPath, config.shSha256]]) {
    if (realpathSync(p) !== p || digest(p) !== h) throw new Error('Executable or runner drift; retain context');
  }
  if (realpathSync('/bin/sh') !== config.shPath) throw new Error('Pinned sh path drift; retain context');
  const bin = statSync(config.privateBin);
  if ((bin.mode & 0o077) || (process.getuid && bin.uid !== process.getuid())) throw new Error('Private bin ownership or mode changed');
  if (Object.hasOwn(config, 'attestation')) {
    const a = config.attestation;
    if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).sort().join() !== 'nonce,receiptDir,runId,version' || a.version !== 1 || typeof a.runId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(a.runId) || typeof a.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(a.nonce) || typeof a.receiptDir !== 'string' || !isAbsolute(a.receiptDir) || /[\x00-\x1f\x7f]/.test(a.receiptDir)) throw new Error('Invalid or unsupported attestation descriptor');
    const st = lstatSync(a.receiptDir);
    if (!st.isDirectory() || realpathSync(a.receiptDir) !== a.receiptDir || (st.mode & 0o7777) !== 0o700 || (process.getuid && st.uid !== process.getuid())) throw new Error('Attestation receipt directory drift; retain context');
  }
  const args = process.argv.slice(4);
  if (process.argv[2] === 'node' || process.argv[2] === 'bash' || process.argv[2] === 'sh') {
    if (typeof process.execve !== 'function') throw new Error('Transparent pinned executable requires process.execve on a supported POSIX Node');
    const target = process.argv[2] === 'node' ? config.nodePath : process.argv[2] === 'bash' ? config.bashPath : config.shPath;
    const argv0 = process.argv[2] === 'sh' ? '/bin/sh' : target;
    if (process.argv[2] === 'node' && Object.hasOwn(config, 'attestation')) {
      const a = config.attestation;
      const temporary = join(a.receiptDir, 'node-producer.tmp');
      const final = join(a.receiptDir, 'node-producer.json');
      const record = { version: 1, phase: 'before-exec', runId: a.runId, nonce: a.nonce, pid: process.pid, mode: 'node', nodePath: config.nodePath, nodeSha256: config.nodeSha256, runnerSha256: config.runnerSha256 };
      // Keep the exclusive temporary link as evidence, including on publication failure.
      writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      const st = lstatSync(temporary);
      if (!st.isFile() || (st.mode & 0o7777) !== 0o600 || (process.getuid && st.uid !== process.getuid())) throw new Error('Attestation temporary file ownership or mode invalid; retain context');
      linkSync(temporary, final);
    }
    process.execve(target, [argv0, ...args], process.env);
    throw new Error('Transparent pinned executable exec unexpectedly returned');
  }
  if (process.argv[2] !== 'backend') throw new Error('Invalid wrapper mode');
  if (config.backend === 'rex') {
    for (const arg of args) {
      if (arg === '--') break;
      if (/^--(?:server|autostart|timeout)(?:=|$)/.test(arg) || /^-[^-]*S/.test(arg)) throw new Error('Conflicting Rex selector or timeout');
    }
    args.unshift('--server', `unix://${config.socket}`, '--autostart=false', '--timeout', `${config.timeoutMs}ms`);
  } else if (config.backend === 'tmux') {
    // All leading tmux options are rejected; flags after the command belong to it.
    if (args[0]?.startsWith('-')) throw new Error('Unsupported tmux global option');
    args.unshift('-N', '-S', config.socket);
  } else throw new Error('Invalid backend');
  const result = spawnSync(config.clientPath, args, { stdio: 'inherit', env: process.env, timeout: config.timeoutMs, killSignal: 'SIGKILL' });
  if (result.error || result.signal || result.status !== 0) throw new Error('Backend client failed or timed out; remote mutation may have occurred; retain context');
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(`Private routing failed: ${error.message}`); process.exitCode = 1; }
}
