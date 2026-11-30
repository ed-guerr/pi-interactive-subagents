// Controlled metadata-only tmux anchor. It never reads stdin or starts children.
import { lstatSync, readFileSync, realpathSync, statSync, watch, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const [dir, runId, nonce] = process.argv.slice(2);
if (process.argv.length !== 5 || !isAbsolute(dir) || realpathSync(dir) !== dir || !statSync(dir).isDirectory() || (statSync(dir).mode & 0o077) || (process.getuid && statSync(dir).uid !== process.getuid()) || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(runId) || !/^[a-f0-9]{32}$/.test(nonce)) throw new Error('Invalid anchor configuration');
const ready = join(dir, 'anchor-ready.json'), release = join(dir, 'anchor-release.json'), invalid = join(dir, 'anchor-invalid.json');
const expected = JSON.stringify({ version: 1, runId, nonce, pid: process.pid });
writeFileSync(ready, expected, { flag: 'wx', mode: 0o600 });
let invalidRecorded = false;
function inspect() {
  try {
    const st = lstatSync(release);
    if (!st.isFile() || (st.mode & 0o7777) !== 0o600 || (process.getuid && st.uid !== process.getuid()) || readFileSync(release, 'utf8') !== expected) throw new Error('Invalid control');
    watcher.close(); clearInterval(timer); process.exitCode = 0;
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (!invalidRecorded) {
      try { writeFileSync(invalid, JSON.stringify({ version: 1, runId, nonce, pid: process.pid }), { flag: 'wx', mode: 0o600 }); invalidRecorded = true; }
      catch (failure) { if (failure?.code === 'EEXIST') invalidRecorded = true; else { watcher.close(); clearInterval(timer); process.exitCode = 1; } }
    }
  }
}
const watcher = watch(dir, inspect);
const timer = setInterval(inspect, 100);
inspect();
