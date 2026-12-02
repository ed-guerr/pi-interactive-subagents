/** Test-only registered-tool host. Importing this module starts no sessions or processes. */
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateIntegrationConfig } from "./config.ts";

type Message = { customType: string; details?: { name?: string; sessionId?: string; attemptId?: string; taskDigest?: string }; [key: string]: any };
type Correlation = { customType: string; name: string; sessionId: string; attemptId?: string; taskDigest?: string };
type Waiter = { match: Correlation; resolve: (message: Message) => void; reject: (error: Error) => void; cleanup: () => void };

/** Buffered observation, not an exactly-once transport or proof of model delivery. */
export class EventMailbox {
  private readonly buffer: Message[] = [];
  private readonly waiters = new Set<Waiter>();
  private failure?: Error;
  private readonly capacity: number;
  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error("Mailbox capacity must be a positive integer");
    this.capacity = capacity;
  }
  private matches(event: Message, match: Correlation): boolean {
    return event.customType === match.customType && event.details?.name === match.name && event.details?.sessionId === match.sessionId && (match.attemptId === undefined || event.details?.attemptId === match.attemptId) && (match.taskDigest === undefined || event.details?.taskDigest === match.taskDigest);
  }
  publish(event: Message): void {
    if (this.failure) throw this.failure;
    for (const waiter of this.waiters) {
      if (this.matches(event, waiter.match)) {
        waiter.cleanup();
        waiter.resolve(event);
        return;
      }
    }
    if (this.buffer.length >= this.capacity) {
      const error = new Error("Mailbox overflow; event evidence is incomplete");
      this.fail(error);
      throw error;
    }
    this.buffer.push(event);
  }
  waitFor(match: Correlation, timeoutMs: number, signal?: AbortSignal): Promise<Message> {
    if (this.failure) return Promise.reject(this.failure);
    if (!match.customType || !match.name || !match.sessionId) return Promise.reject(new Error("Exact event type, name and sessionId are required"));
    if (match.customType === "subagent_result" && (typeof match.attemptId !== "string" || !match.attemptId || typeof match.taskDigest !== "string" || !/^[a-f0-9]{64}$/.test(match.taskDigest))) return Promise.reject(new Error("Exact attempt ID and task digest are required for result correlation"));
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) return Promise.reject(new Error("Timeout must be finite and positive"));
    if (signal?.aborted) return Promise.reject(new Error("Mailbox wait aborted"));
    const index = this.buffer.findIndex((event) => this.matches(event, match));
    if (index !== -1) return Promise.resolve(this.buffer.splice(index, 1)[0]);
    if (this.waiters.size >= this.capacity) {
      const error = new Error("Mailbox waiter overflow; observation stopped");
      this.fail(error);
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const abort = () => { waiter.cleanup(); reject(new Error("Mailbox wait aborted")); };
      const timer = setTimeout(() => { waiter.cleanup(); reject(new Error("Mailbox wait timeout")); }, timeoutMs);
      const waiter: Waiter = {
        match, resolve, reject,
        cleanup: () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); this.waiters.delete(waiter); },
      };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters) { waiter.cleanup(); waiter.reject(error); }
  }
  close(): void { this.fail(new Error("Mailbox closed")); }
}

type HostOptions = {
  fixtureDir: string;
  sessionId: string;
  initializer: (api: any) => void | Promise<void>;
  mailboxCapacity?: number;
  /** Future adapter must provide its own verified, per-invocation guard. */
  validateMutation?: (toolName: string, params: unknown) => boolean | Promise<boolean>;
};

/** Does not emit session_shutdown: that handler may close or abort uncertain work. */
export async function createTestHost(options: HostOptions) {
  if (!isAbsolute(options.fixtureDir) || !options.sessionId.trim()) throw new Error("Absolute fixtureDir and nonempty sessionId required");
  const sessionFile = join(options.fixtureDir, "parent.jsonl");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: options.sessionId, timestamp: new Date().toISOString(), cwd: options.fixtureDir }) + "\n", { flag: "wx" });
  const mailbox = new EventMailbox(options.mailboxCapacity ?? 256);
  let fault: Error | undefined;
  let closed = false;
  const capture = (message: Message) => {
    try { mailbox.publish(message); }
    catch (cause) {
      if (!fault) fault = new Error(`Host message capture failed (${cause instanceof Error && /overflow/i.test(cause.message) ? "overflow" : "closed or invalid"}); evidence is incomplete`, { cause });
    }
  };
  const assertUsable = () => {
    if (fault) throw fault;
    if (closed) throw new Error("Host closed");
  };
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const api = {
    on(name: string, handler: (...args: any[]) => any) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); },
    registerTool(tool: any) { if (tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`); tools.set(tool.name, tool); },
    registerCommand() {}, registerMessageRenderer() {},
    sendMessage(message: Message) { capture(message); },
    sendUserMessage(message: unknown) { capture({ customType: "host_user_message", content: message }); },
  };
  const ctx = {
    cwd: options.fixtureDir,
    hasUI: false,
    sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => options.sessionId, getSessionDir: () => options.fixtureDir },
    ui: { setWidget() {}, setStatus() {}, notify() {} },
  };
  if (typeof options.initializer !== "function") throw new Error("Explicit extension initializer required");
  await options.initializer(api);
  for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
  assertUsable();
  return {
    mailbox,
    sessionFile,
    fault: () => fault,
    toolNames: () => [...tools.keys()],
    async invoke(name: string, params: unknown) {
      assertUsable();
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unknown registered tool: ${name}`);
      if ((name === "subagent" || name === "subagent_message") && (!options.validateMutation || await options.validateMutation(name, params) !== true)) {
        throw new Error(`Mutation guard rejected ${name}; owned-context preflight required`);
      }
      assertUsable();
      return await tool.execute(`host-${name}`, params, undefined, undefined, ctx);
    },
    close() { closed = true; mailbox.close(); },
  };
}

/** Static checks are not live backend ownership or private-CLI attestation. */
export async function createFrozenTestHost(input: unknown, env: NodeJS.ProcessEnv, attestMutation?: (name: string, params: unknown) => Promise<boolean>, fixtureToolMember?: string) {
  const config = validateIntegrationConfig(input, env);
  if (!config) throw new Error("Explicit integration configuration is required");
  const module = await import(pathToFileURL(join(config.source.root, "pi-extension/subagents/index.ts")).href);
  if (typeof module.default !== "function") throw new Error("Frozen source entry has no extension initializer");
  if (fixtureToolMember !== undefined) {
    const manifest = JSON.parse(readFileSync(config.source.manifest, "utf8"));
    if (!Object.hasOwn(manifest.files, fixtureToolMember) || typeof module.registerToolExtension !== "function") throw new Error("Fixture tool must be pinned in the frozen source manifest and registration supported");
    module.registerToolExtension("integration_active_tools", join(config.source.root, fixtureToolMember));
  }
  return createTestHost({
    fixtureDir: config.fixtureDir,
    sessionId: config.runId,
    initializer: module.default,
    validateMutation: async (name, params) => {
      validateIntegrationConfig(input, env);
      if (!attestMutation) throw new Error("Owned-context and private-CLI attestation adapter is not implemented");
      const attested = await attestMutation(name, params);
      validateIntegrationConfig(input, env);
      if (attested !== true) throw new Error("Owned-context and private-CLI attestation failed");
      return true;
    },
  });
}
