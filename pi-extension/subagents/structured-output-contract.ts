import { createHash, randomBytes } from "node:crypto";
import { constants, openSync, closeSync, fstatSync, readSync, writeFileSync, fsyncSync, linkSync, unlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { SchemaDescriptor } from "./structured-output.ts";

export type StructuredContractMarker = Readonly<{ version: 1; digest: string }>;
// A 32 KiB canonical schema can nearly double when JSON-escaped in the wrapper.
const LIMIT = 96 * 1024;
const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const exact = (v: any, keys: string[]) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(",") === [...keys].sort().join(",");
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function identity(session: string): string {
  if (typeof session !== "string" || !isAbsolute(session) || Buffer.byteLength(session) > 4096 || /[\x00-\x1f\x7f]/.test(session)) throw new Error("Invalid structured contract session identity");
  return join(realpathSync(dirname(session)), basename(session));
}
function validateDescriptor(value: any): asserts value is SchemaDescriptor {
  if (!exact(value, ["version", "dialect", "schema", "digest"]) || value.version !== 1 || value.dialect !== "draft7" || typeof value.schema !== "string" || Buffer.byteLength(value.schema) > 32768 || !digest(value.digest) || hash(value.schema) !== value.digest) throw new Error("Invalid structured contract descriptor or digest");
}
function markerOf(value: unknown): asserts value is StructuredContractMarker {
  const marker = value as any;
  if (!exact(marker, ["version", "digest"]) || marker.version !== 1 || !digest(marker.digest)) throw new Error("Invalid structured contract marker");
}
function privateRead(path: string): Buffer | undefined {
  if (!constants.O_NONBLOCK || !constants.O_NOFOLLOW) throw new Error("Safe structured contract reads unavailable");
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch (error: any) { if (error?.code === "ENOENT") return undefined; throw error; }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o7777) !== 0o600 || (typeof process.getuid === "function" && before.uid !== process.getuid()) || before.size > LIMIT) throw new Error("Unsafe structured contract artifact");
    const data = Buffer.alloc(before.size + 1); let n = 0;
    while (n < data.length) { const count = readSync(fd, data, n, data.length - n, n); if (!count) break; n += count; }
    const after = fstatSync(fd);
    if (n !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("Invalid structured contract artifact mutation");
    return data.subarray(0, n);
  } finally { closeSync(fd); }
}
function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
/** Exclusively publish prepared contract before dispatch. Failures retain uncertain artifacts. */
export function persistStructuredContract(session: string, descriptor: SchemaDescriptor): StructuredContractMarker {
  validateDescriptor(descriptor);
  const canonical = identity(session), path = `${canonical}.structured-output.json`, dir = dirname(path);
  const data = Buffer.from(JSON.stringify({ version: 1, sessionDigest: hash(canonical), descriptor }));
  if (data.length > LIMIT || !constants.O_NOFOLLOW) throw new Error("Invalid structured contract bounds or unavailable safe writes");
  const temp = join(dir, `.structured-pending-${randomBytes(16).toString("hex")}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  linkSync(temp, path); syncDirectory(dir); unlinkSync(temp); syncDirectory(dir);
  return Object.freeze({ version: 1, digest: descriptor.digest });
}
/** Marker must itself be retained in the authenticated loadout. */
export function readStructuredContract(session: string, marker: unknown): SchemaDescriptor | undefined {
  const canonical = identity(session), data = privateRead(`${canonical}.structured-output.json`);
  if (marker === undefined) {
    if (data !== undefined) throw new Error("Structured contract marker missing");
    return undefined;
  }
  markerOf(marker);
  if (data === undefined) throw new Error("Structured contract artifact missing");
  let record: any;
  try { record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)); }
  catch (cause) { throw new Error("Invalid structured contract JSON", { cause }); }
  if (!exact(record, ["version", "sessionDigest", "descriptor"]) || record.version !== 1 || record.sessionDigest !== hash(canonical)) throw new Error("Invalid structured contract version or session identity");
  validateDescriptor(record.descriptor);
  if (record.descriptor.digest !== marker.digest) throw new Error("Structured contract digest mismatch");
  return Object.freeze(record.descriptor);
}
