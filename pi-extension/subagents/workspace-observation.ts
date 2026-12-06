import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Advisory cooperative observation, not descriptor-relative confinement or an atomic snapshot.
export type Observation = { state: "available"; digest: string; at: string } | { state: "unavailable"; reason: string; at: string };
export const observationPolicy = { version: 1, kind: "cooperative-node-content", maxEntries: 10000, maxBytes: 104857600, deadlineMs: 5000 } as const;

export function observeWorkspace(root: string): Observation {
  const at = new Date().toISOString(), start = Date.now(), hash = createHash("sha256");
  let count = 0, bytes = 0;
  const check = () => { if (Date.now() - start > observationPolicy.deadlineMs) throw new Error("observation deadline exceeded"); };
  const same = (a: any, b: any) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
  const entry = (label: string, data: Buffer | string) => { const b = Buffer.isBuffer(data) ? data : Buffer.from(data); hash.update(`${Buffer.byteLength(label)}:${label}:${b.length}:`); hash.update(b); };
  function file(path: string, label: string, optional = false, capture?: (data: Buffer) => void) {
    check(); let st;
    try { st = lstatSync(path); } catch (e: any) { if (optional && e.code === "ENOENT") { entry(label, "absent"); return null; } throw e; }
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error("unsupported file or link");
    if (++count > observationPolicy.maxEntries || (bytes += st.size) > observationPolicy.maxBytes) throw new Error("observation size limit exceeded");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd); if (!same(st, before)) throw new Error("file changed during observation");
      const data = Buffer.alloc(before.size + 1); let n = 0, got: number;
      while (n < data.length && (got = readSync(fd, data, n, Math.min(65536, data.length - n), null)) > 0) { n += got; check(); }
      const after = fstatSync(fd), pathAfter = lstatSync(path);
      if (n !== before.size || !same(before, after) || !same(after, pathAfter)) throw new Error("file changed during observation");
      check(); entry(label, `${st.mode & 0o7777}:`); entry(label, data.subarray(0, n));
      capture?.(data.subarray(0, n));
      return `${st.mode & 0o7777}:${createHash("sha256").update(data.subarray(0, n)).digest("hex")}`;
    } finally { closeSync(fd); }
  }
  function walk(dir: string, rel: string) {
    check(); const before = lstatSync(dir);
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("unsupported directory or link");
    if (++count > observationPolicy.maxEntries) throw new Error("observation entry limit exceeded");
    entry(`dir:${rel}`, String(before.mode & 0o7777));
    const names: string[] = [], handle = opendirSync(dir);
    try { let item; while ((item = handle.readSync()) !== null) { check(); if (names.length + count >= observationPolicy.maxEntries) throw new Error("observation entry limit exceeded"); names.push(item.name); } } finally { handle.closeSync(); }
    names.sort();
    for (const name of names) {
      if (!rel && name === ".git") continue;
      if (rel && name === ".git") throw new Error("nested Git worktree unsupported");
      check(); const p = join(dir, name), r = rel ? `${rel}/${name}` : name, s = lstatSync(p);
      if (s.isDirectory() && !s.isSymbolicLink()) walk(p, r); else file(p, `file:${r}`);
    }
    if (!same(before, lstatSync(dir))) throw new Error("directory changed during observation");
  }
  try {
    if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error("safe file flags unavailable");
    if (realpathSync(root) !== root) throw new Error("workspace path changed");
    // Managed worktrees use a .git file. Resolve administrative HEAD/index without hooks or filters.
    const marker = join(root, ".git"), st = lstatSync(marker);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) throw new Error("unsupported Git administrative marker");
    const markerDigest = file(marker, "git-marker");
    const markerFd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let markerText: string;
    try { const s = fstatSync(markerFd); if (!same(st, s)) throw new Error("Git marker changed"); const b = Buffer.alloc(4097), n = readSync(markerFd, b, 0, b.length, 0); if (n !== s.size || !same(s, fstatSync(markerFd))) throw new Error("Git marker changed"); markerText = b.subarray(0, n).toString("utf8"); } finally { closeSync(markerFd); }
    if (!/^gitdir: [^\r\n]+\n?$/.test(markerText)) throw new Error("invalid Git administrative marker");
    const gitdir = realpathSync(resolve(root, markerText.trim().slice(8)));
    for (const dir of [gitdir, dirname(dirname(gitdir))]) {
      const d = opendirSync(dir); let entries = 0;
      try { let item; while ((item = d.readSync()) !== null) { check(); if (++entries > observationPolicy.maxEntries) throw new Error("Git administrative entry limit exceeded"); if (item.name.startsWith("sharedindex.")) throw new Error("split Git index unsupported"); } } finally { d.closeSync(); }
    }
    // Managed branches are loose direct refs. Refuse packed, symbolic or linked refs rather
    // than asking Git to follow unobserved reference dependencies.
    let symbolicText = "";
    const symbolic = file(join(gitdir, "HEAD"), "git-symbolic-head", false, data => { symbolicText = data.toString("utf8"); });
    const match = /^ref: (refs\/heads\/pi-workspace\/[a-f0-9]{32})\n?$/.exec(symbolicText);
    if (!match) throw new Error("unsupported Git HEAD reference");
    const common = dirname(dirname(gitdir));
    let refDir = common;
    for (const part of ["refs", "heads", "pi-workspace"]) {
      refDir = join(refDir, part); const s = lstatSync(refDir);
      if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("unsupported Git reference directory or link");
    }
    const refPath = join(refDir, match[1].split("/").at(-1)!);
    let refText = "";
    const ref = file(refPath, "git-branch-ref", false, data => { refText = data.toString("utf8"); });
    if (!/^[a-f0-9]{40}([a-f0-9]{24})?\n?$/.test(refText)) throw new Error("unsupported Git branch reference");
    const index = file(join(gitdir, "index"), "git-index", true);
    walk(root, ""); check();
    if (markerDigest !== file(marker, "git-marker-end") || symbolic !== file(join(gitdir, "HEAD"), "git-symbolic-head-end") || ref !== file(refPath, "git-branch-ref-end") || index !== file(join(gitdir, "index"), "git-index-end", true)) throw new Error("Git state changed during observation");
    return { state: "available", digest: hash.digest("hex"), at };
  } catch (error: any) {
    const reason = typeof error?.message === "string" ? error.message.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200) : "observation failed";
    return { state: "unavailable", reason, at };
  }
}
