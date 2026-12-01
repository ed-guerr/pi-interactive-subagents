import { spawn } from "node:child_process";
import type { buildOwnedRexAnchorSessionRequest } from "./owned-rex.ts";

// Internal fixed-operation transport. An exit observation says nothing about descendants.
type Root = "not-started" | "exited" | "unknown";
type Category = "client" | "metadata" | "deadline" | "cancellation";
export class RexClientFault extends Error {
  readonly category: Category;
  readonly root: Root;
  constructor(category: Category, message: string, root: Root, cause?: unknown) {
    super(message, { cause }); this.category = category; this.root = root;
  }
}
type Options = { executable: string; endpoint: string; env: Record<string, string>; clientTimeout: number; until: number; signal?: AbortSignal; stopSignal: AbortSignal; redactCauses?: boolean };
// External client errors may retain argv or parsed output in non-enumerable
// properties. Never retain them in a create operation's diagnostic tree.
function redactClientCauses(pending: Promise<{ data: unknown; root: "exited" }>): Promise<{ data: unknown; root: "exited" }> {
  return pending.catch((error: unknown) => {
    if (error instanceof RexClientFault) {
      const detail = error.cause === undefined ? undefined : new Error(error.cause instanceof AggregateError ? "Client and termination error details withheld" : "Client error details withheld");
      throw new RexClientFault(error.category, error.message, error.root, detail);
    }
    throw new RexClientFault("client", "Client request failed; details withheld", "unknown");
  });
}
// Only a process adapter is injectable; the command and its arguments are fixed here.
export function requestRexIdentity(options: Options, launch: typeof spawn = spawn): Promise<{ data: unknown; root: "exited" }> {
  const pending = requestFixed("identity", options, launch);
  return options.redactCauses ? redactClientCauses(pending) : pending;
}

/** Sends only the documented atomic idle guard; acknowledgement is not server-exit evidence. */
export function requestRexIdleStop(options: Options, launch: typeof spawn = spawn): Promise<{ data: unknown; root: "exited" }> {
  return requestFixed("idle-stop", options, launch);
}

export function requestRexAnchorCreate(options: Options, payload: ReturnType<typeof buildOwnedRexAnchorSessionRequest>, launch: typeof spawn = spawn): Promise<{ data: unknown; root: "exited" }> {
  let body: string;
  try { body = JSON.stringify(payload); if (typeof body !== "string") throw new Error("Invalid request"); }
  catch { return Promise.reject(new RexClientFault("client", "Anchor create request serialization failed", "not-started")); }
  return redactClientCauses(requestFixed("anchor-create", options, launch, body));
}

function requestFixed(operation: "identity" | "idle-stop" | "anchor-create", options: Options, launch: typeof spawn, body?: string): Promise<{ data: unknown; root: "exited" }> {
  return new Promise((resolve, reject) => {
    const remaining = options.until - Date.now() - 250;
    if (remaining <= 0) return reject(new RexClientFault("deadline", "No time for Rex metadata request", "not-started"));
    if (options.signal?.aborted || options.stopSignal.aborted) return reject(new RexClientFault("cancellation", "Rex metadata request cancelled", "not-started"));
    const requestMs = Math.max(1, Math.min(options.clientTimeout, remaining));
    let cli: ReturnType<typeof spawn>;
    try {
      const command = operation === "identity" ? ["whoami", "--json"] : operation === "idle-stop" ? ["api", "call", "server.stop", '{"if_idle":true}'] : ["api", "call", "session.create", body!];
      cli = launch(options.executable, ["--server", options.endpoint, "--autostart=false", "--timeout", `${requestMs}ms`, ...command], { env: options.env, stdio: ["ignore", "pipe", "ignore"] });
    } catch (cause) { return reject(new RexClientFault("client", "Metadata client spawn failed", "not-started", cause)); }
    let done = false, exited = false, closed = false, launchFailed = false;
    let exitCode: number | null = null, exitSignal: NodeJS.Signals | null = null;
    let bytes = 0, primary: { category: Category; message: string; cause?: unknown } | undefined;
    const chunks: Buffer[] = [];
    const secondary: unknown[] = [];
    const noteSecondary = (cause: unknown) => {
      if (secondary.length < 8) secondary.push(cause);
      else if (secondary.length === 8) secondary.push(new Error("Further client errors omitted"));
    };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const root = (): Root => exited ? "exited" : launchFailed ? "not-started" : "unknown";
    // After settlement a ChildProcess may emit a late error; this stateless sink
    // owns no operation resources and prevents an unhandled EventEmitter error.
    const lateError = () => {};
    const finish = () => {
      if (done) return;
      done = true; clearTimeout(deadline); clearTimeout(hard); if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort); options.stopSignal.removeEventListener("abort", abort);
      cli.removeListener("exit", onExit); cli.removeListener("close", onClose); cli.removeListener("error", onError);
      cli.on("error", lateError);
      cli.stdout?.removeListener("data", onData); cli.stdout?.removeListener("error", onStreamError);
      cli.stdout?.on("error", lateError); cli.stdout?.destroy(); cli.unref();
      if (!primary && Date.now() >= options.until - 250) primary = { category: "deadline", message: "Metadata request deadline exceeded" };
      if (primary) {
        const cause = secondary.length ? new AggregateError([...(primary.cause === undefined ? [] : [primary.cause]), ...secondary], "Metadata client operation and termination errors") : primary.cause;
        reject(new RexClientFault(primary.category, primary.message, root(), cause)); return;
      }
      if (!exited || exitCode !== 0 || exitSignal) {
        const message = operation === "identity" ? "Metadata client exited unsuccessfully" : `${operation === "idle-stop" ? "Idle-stop" : "Anchor-create"} client exited unsuccessfully (code ${exitCode}, signal ${exitSignal})`;
        reject(new RexClientFault("client", message, root())); return;
      }
      let data: unknown;
      try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))); }
      catch (cause) { reject(new RexClientFault("metadata", operation === "identity" ? "Malformed metadata" : operation === "idle-stop" ? "Malformed idle-stop acknowledgement" : "Malformed anchor-create receipt", "exited", operation === "identity" ? cause : undefined)); return; }
      if (operation === "idle-stop" && (data === null || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 0)) {
        reject(new RexClientFault("metadata", "Invalid idle-stop acknowledgement", "exited")); return;
      }
      resolve({ data, root: "exited" });
    };
    const signalClient = (signal: NodeJS.Signals) => {
      try { if (!cli.kill(signal)) noteSecondary(new Error(`Metadata client ${signal} was not accepted`)); }
      catch (cause) { noteSecondary(cause); }
    };
    const terminate = (category: Category, message: string, cause?: unknown) => {
      if (done || primary) return;
      primary = { category, message, cause };
      if (exited || launchFailed) { finish(); return; }
      signalClient("SIGTERM");
      killTimer = setTimeout(() => { if (!done && !exited) signalClient("SIGKILL"); }, 100);
    };
    const abort = () => terminate("cancellation", "Metadata request cancelled");
    const deadline = setTimeout(() => terminate("deadline", "Metadata request deadline exceeded"), remaining);
    const hard = setTimeout(() => {
      if (!primary) primary = { category: "deadline", message: "Metadata client root exit not confirmed" };
      if (!exited && !launchFailed) noteSecondary(new Error("Metadata client root exit not confirmed"));
      finish();
    }, Math.max(1, options.until - Date.now()));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done || exited) return;
      exited = true; exitCode = code; exitSignal = signal;
      if (closed || primary) finish();
    };
    const onClose = () => { if (done || closed) return; closed = true; if (exited || launchFailed) finish(); };
    const onError = (cause: Error) => {
      if (done) return;
      if (!cli.pid && !exited) {
        launchFailed = true;
        if (primary) noteSecondary(cause); else primary = { category: "client", message: "Metadata client spawn failed", cause };
        finish();
      } else if (primary) noteSecondary(cause);
      else terminate("client", "Metadata client error", cause);
    };
    const onStreamError = (cause: Error) => terminate("client", "Metadata output stream failed", cause);
    const onData = (chunk: Buffer) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > 65536) terminate("client", "Metadata output exceeds limit"); else chunks.push(chunk);
    };
    cli.on("error", onError); cli.on("exit", onExit); cli.on("close", onClose);
    cli.stdout?.on("data", onData); cli.stdout?.on("error", onStreamError);
    options.signal?.addEventListener("abort", abort, { once: true }); options.stopSignal.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted || options.stopSignal.aborted) abort();
  });
}
