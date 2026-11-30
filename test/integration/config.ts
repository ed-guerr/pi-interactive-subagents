/** Static integration prerequisites only. No backend commands or live ownership attestation. */
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const checkoutRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const entry = "pi-extension/subagents/index.ts";
const hashPattern = /^[0-9a-f]{64}$/;
function object(value: any, label: string): any {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}
function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) throw new Error(`${label} must be a nonempty exact string`);
  return value;
}
function absolute(value: unknown, label: string): string {
  const path = text(value, label);
  if (!isAbsolute(path)) throw new Error(`${label} must be absolute`);
  try { return realpathSync(path); } catch (cause) { throw new Error(`${label} does not resolve`, { cause }); }
}
function directory(value: unknown, label: string): string {
  const path = absolute(value, label);
  if (!statSync(path).isDirectory()) throw new Error(`${label} must be an existing directory`);
  return path;
}
function json(value: unknown, label: string): any {
  const path = absolute(value, label);
  try { return object(JSON.parse(readFileSync(path, "utf8")), label); }
  catch (cause) { throw new Error(`${label} must be valid JSON object`, { cause }); }
}
function digest(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function contains(a: string, b: string): boolean { const part = relative(a, b); return part === "" || (!part.startsWith(`..${sep}`) && part !== ".." && !isAbsolute(part)); }
function sourceMember(root: string, name: string): string {
  if (typeof name !== "string" || !name || isAbsolute(name) || name.includes("\\") || name.split("/").some(p => !p || p === "." || p === "..")) throw new Error(`Invalid source manifest member path: ${name}`);
  let path = root;
  for (const component of name.split("/")) {
    path = join(path, component);
    let stat;
    try { stat = lstatSync(path); } catch (cause) { throw new Error(`Source manifest member missing: ${name}`, { cause }); }
    if (stat.isSymbolicLink()) throw new Error(`Source manifest member contains symlink: ${name}`);
  }
  if (!contains(root, realpathSync(path)) || !statSync(path).isFile()) throw new Error(`Invalid source manifest member path: ${name}`);
  return path;
}
function sourceFiles(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, dir))) {
    const member = `${dir}/${name}`;
    const stat = lstatSync(join(root, member));
    if (stat.isSymbolicLink()) throw new Error(`Source tree contains symlink: ${member}`);
    if (stat.isDirectory()) out.push(...sourceFiles(root, member));
    else if (stat.isFile()) out.push(member);
    else throw new Error(`Unsupported source tree member: ${member}`);
  }
  return out;
}

export function validateIntegrationConfig(input: unknown, env: NodeJS.ProcessEnv): any | null {
  if (input === undefined || input === null) return null;
  const config = object(input, "integration config");
  if (config.version !== 1) throw new Error("Integration config version must be 1");
  if (config.backend !== "rex" && config.backend !== "tmux") throw new Error("Integration backend must be rex or tmux");
  const runId = text(config.runId, "runId");
  text(config.model, "model");
  const profile = directory(config.profile, "profile");
  const cli = object(config.cli, "CLI");
  const cliPath = absolute(cli.path, "CLI path");
  if (contains(profile, cliPath)) throw new Error("CLI path must not be inside the supplied profile");
  if (!statSync(cliPath).isFile()) throw new Error("CLI path must be a file");
  try { accessSync(cliPath, constants.X_OK); } catch (cause) { throw new Error("CLI path must be executable", { cause }); }
  if (typeof cli.sha256 !== "string" || !hashPattern.test(cli.sha256) || digest(cliPath) !== cli.sha256) throw new Error("CLI hash mismatch or invalid SHA-256");
  const artifacts = directory(config.artifactDir, "artifactDir");
  const fixtures = directory(config.fixtureDir, "fixtureDir");
  const source = object(config.source, "source");
  const sourceRoot = directory(source.root, "source root");
  const checkout = realpathSync(checkoutRoot);
  if (contains(checkout, sourceRoot) || contains(sourceRoot, checkout)) throw new Error("Source root must be a separate frozen snapshot, not the active checkout");
  for (const dir of [artifacts, fixtures]) if (contains(checkout, dir) || contains(dir, checkout)) throw new Error("Artifact and fixture directories must be outside the active checkout");
  for (const [label, path] of [["source manifest", source.manifest], ["context manifest", config.contextManifest]] as const) {
    if (contains(profile, absolute(path, label))) throw new Error(`${label} must not be inside the supplied profile`);
  }
  for (const [i, a] of [sourceRoot, profile, artifacts, fixtures].entries()) {
    for (const b of [sourceRoot, profile, artifacts, fixtures].slice(i + 1)) if (contains(a, b) || contains(b, a)) throw new Error("Source, profile, artifactDir and fixtureDir must be isolated and non-overlapping");
  }
  const revision = text(source.revision, "source revision");
  const manifest = json(source.manifest, "source manifest");
  if (manifest.version !== 1 || manifest.revision !== revision) throw new Error("Source manifest version or revision mismatch");
  const files = object(manifest.files, "source manifest files");
  if (!Object.hasOwn(files, entry)) throw new Error(`Source manifest must cover ${entry}`);
  for (const [name, hash] of Object.entries(files)) {
    const path = sourceMember(sourceRoot, name);
    if (typeof hash !== "string" || !hashPattern.test(hash) || digest(path) !== hash) throw new Error(`Source hash mismatch for ${name}`);
  }
  for (const name of sourceFiles(sourceRoot, "pi-extension/subagents")) {
    if (!Object.hasOwn(files, name)) throw new Error(`Uncovered source file: ${name}`);
  }
  const context = json(config.contextManifest, "owned-context manifest");
  if (context.version !== 1 || context.backend !== config.backend || context.runId !== runId) throw new Error("Owned-context manifest version, backend or runId mismatch");
  const anchors = object(context.anchors, "context anchors");
  const required = config.backend === "rex" ? ["REX_BLOCK"] : ["TMUX", "TMUX_PANE"];
  const keys = Object.keys(anchors);
  if (keys.length !== required.length || required.some(key => !Object.hasOwn(anchors, key))) throw new Error(`Context anchors must contain exactly ${required.join(", ")}`);
  for (const key of required) if (text(anchors[key], `context anchor ${key}`) !== env[key]) throw new Error(`Context anchor ${key} does not match supplied environment`);
  return { ...config, source: { ...source, root: sourceRoot }, cli: { ...cli, path: cliPath }, profile, artifactDir: artifacts, fixtureDir: fixtures };
}
