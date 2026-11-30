// Explicit isolated test-only driver. No backend, model, cleanup, or shutdown on import.
import { renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

const [modulePath, reportPath, duration] = process.argv.slice(2);
const timeout = Number(duration);
if (!isAbsolute(modulePath ?? "") || !isAbsolute(reportPath ?? "") || !Number.isFinite(timeout) || timeout <= 0 || timeout > 2147483647) process.exit(125);
const temp = `${reportPath}.${process.pid}.tmp`;
let phase = "starting";
function update(next) {
  phase = next;
  writeFileSync(temp, JSON.stringify({ version: 1, phase, driverPid: process.pid }), { flag: "wx", mode: 0o600 });
  renameSync(temp, reportPath);
}
try { writeFileSync(reportPath, JSON.stringify({ version: 1, phase, driverPid: process.pid }), { flag: "wx", mode: 0o600 }); }
catch { process.exit(125); }
const timer = setTimeout(() => {
  try { update("deadline"); } catch { /* retain prior evidence */ }
  process.exit(124);
}, timeout);
try {
  const module = await import(pathToFileURL(modulePath).href);
  if (typeof module.run !== "function") throw new Error("missing run");
  await module.run();
  update("completed");
  clearTimeout(timer);
  process.exit(0);
} catch {
  try { update("failed"); } catch { /* retain prior evidence */ }
  clearTimeout(timer);
  process.exit(1);
}
