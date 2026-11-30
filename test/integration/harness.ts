/** Integration entry gate. No backend commands or live startup on import. */
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { validateIntegrationConfig } from "./config.ts";

/** Ambient TMUX/REX_BLOCK never select a backend. Adapter remains unavailable. */
export function getAvailableBackends(env: NodeJS.ProcessEnv = process.env): string[] {
  const configPath = env.PI_INTEGRATION_CONFIG;
  const legacy = ["PI_TEST_BACKEND", "PI_TEST_MODEL", "PI_TEST_CLI", "PI_TEST_PROFILE", "PI_TEST_SOURCE_MANIFEST", "PI_TEST_CONTEXT_MANIFEST"];
  if (configPath !== undefined) {
    if (!configPath || !isAbsolute(configPath)) throw new Error("PI_INTEGRATION_CONFIG must be an absolute configuration JSON path");
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(configPath, "utf8")); }
    catch (cause) { throw new Error("PI_INTEGRATION_CONFIG cannot be read as JSON", { cause }); }
    if (!parsed) throw new Error("PI_INTEGRATION_CONFIG must contain an explicit configuration object");
    validateIntegrationConfig(parsed, env);
    throw new Error("Owned-context/private-CLI adapter and live preflight are not implemented; live integration remains disabled");
  }
  if (legacy.some(key => Object.hasOwn(env, key))) throw new Error("Explicit integration configuration requires PI_INTEGRATION_CONFIG and an owned-context adapter; live integration remains disabled");
  return [];
}
