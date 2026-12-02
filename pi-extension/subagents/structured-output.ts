import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { hasUnsupportedNumbers } from "./structured-output-json.mjs";

/** Internal foundation only: it is not connected to delegation tools or results. */
// Version 1 canonical form: recursively UTF-16-sorted object keys, original array order.
export type SchemaDescriptor = Readonly<{ version: 1; dialect: "draft7"; schema: string; digest: string }>;
type Failure = { status: "invalid" | "unavailable" | "cancelled"; reason: string };
export type Outcome = { status: "valid" } | Failure;
export type Preparation = Failure | { status: "valid"; descriptor: SchemaDescriptor };
type Options = { signal?: AbortSignal };
type Job = { operation: "prepare" | "validate"; schema: string; output?: string; signal?: AbortSignal; resolve: (result: Outcome) => void; timer?: ReturnType<typeof setTimeout>; abort?: () => void; worker?: Worker; completion?: Promise<void> };
type ServiceOptions = { deadlineMs?: number; concurrency?: number; queueLimit?: number; workerFactory?: () => Worker };
const DRAFT7 = "http://json-schema.org/draft-07/schema#";
const digest = (schema: string) => createHash("sha256").update(schema, "utf8").digest("hex");
const failure = (status: Failure["status"], reason: string): Failure => ({ status, reason });

function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function schemaText(input: unknown): { schema: string } | { reason: string } {
  if (typeof input !== "string") return { reason: "schema-type" };
  if (Buffer.byteLength(input, "utf8") > 32768) return { reason: "schema-size" };
  let value: unknown;
  try { value = JSON.parse(input); } catch { return { reason: "schema-json" }; }
  if (hasUnsupportedNumbers(input)) return { reason: "schema-number-unsupported" };
  if (typeof value !== "boolean" && (!value || typeof value !== "object" || Array.isArray(value))) return { reason: "schema-shape" };
  const stack: [unknown, number][] = [[value, 0]];
  let nodes = 0;
  while (stack.length) {
    const [item, depth] = stack.pop()!;
    if (++nodes > 10000 || depth > 64) return { reason: "schema-complexity" };
    if (item && typeof item === "object") {
      for (const child of Object.values(item)) stack.push([child, depth + 1]);
    }
  }
  if (typeof value === "object" && value !== null) {
    const root = value as Record<string, unknown>;
    if (root.$schema !== undefined && root.$schema !== DRAFT7) return { reason: "schema-dialect" };
    if (root.$async !== undefined) return { reason: "async-schema" };
  }
  const schema = canonical(value);
  if (Buffer.byteLength(schema, "utf8") > 32768) return { reason: "schema-size" };
  return { schema };
}

/** Owns every worker it creates. Call dispose when the consumer is finished. */
export class StructuredOutputValidator {
  private readonly deadlineMs: number;
  private readonly concurrency: number;
  private readonly queueLimit: number;
  private readonly factory: () => Worker;
  private readonly queue: Job[] = [];
  private readonly active = new Set<Job>();
  private disposed = false;
  private uncertain = false;
  private disposal?: Promise<void>;

  constructor(options: ServiceOptions = {}) {
    this.deadlineMs = options.deadlineMs ?? 2000;
    this.concurrency = options.concurrency ?? 2;
    this.queueLimit = options.queueLimit ?? 8;
    if (!Number.isInteger(this.deadlineMs) || this.deadlineMs < 1 || this.deadlineMs > 30000 ||
        !Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 4 ||
        !Number.isInteger(this.queueLimit) || this.queueLimit < 0 || this.queueLimit > 32) throw new Error("Invalid validator resource limits");
    this.factory = options.workerFactory ?? (() => new Worker(new URL("./structured-output-worker.mjs", import.meta.url), {
      execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    }));
  }

  async prepare(input: string, options: Options = {}): Promise<Preparation> {
    if (options.signal?.aborted) return failure("cancelled", "aborted");
    if (this.disposed || this.uncertain) return failure("unavailable", this.disposed ? "disposed" : "cleanup-uncertain");
    const parsed = schemaText(input);
    if ("reason" in parsed) return failure("invalid", parsed.reason);
    const { schema } = parsed;
    const result = await this.submit("prepare", schema, undefined, options.signal);
    if (result.status !== "valid") return result;
    return { status: "valid", descriptor: Object.freeze({ version: 1, dialect: "draft7", schema, digest: digest(schema) }) };
  }

  async validate(descriptor: SchemaDescriptor, output: string, options: Options = {}): Promise<Outcome> {
    if (options.signal?.aborted) return failure("cancelled", "aborted");
    if (this.disposed || this.uncertain) return failure("unavailable", this.disposed ? "disposed" : "cleanup-uncertain");
    if (!descriptor || descriptor.version !== 1 || descriptor.dialect !== "draft7" || typeof descriptor.schema !== "string" || typeof descriptor.digest !== "string") return failure("invalid", "descriptor-invalid");
    const parsed = schemaText(descriptor.schema);
    if (!("schema" in parsed) || parsed.schema !== descriptor.schema || digest(descriptor.schema) !== descriptor.digest) return failure("invalid", "descriptor-invalid");
    if (typeof output !== "string") return failure("invalid", "output-type");
    if (Buffer.byteLength(output, "utf8") > 16 * 1024 * 1024) return failure("unavailable", "output-size");
    return this.submit("validate", descriptor.schema, output, options.signal);
  }

  private submit(operation: Job["operation"], schema: string, output?: string, signal?: AbortSignal): Promise<Outcome> {
    if (this.disposed || this.uncertain) return Promise.resolve(failure("unavailable", this.disposed ? "disposed" : "cleanup-uncertain"));
    if (signal?.aborted) return Promise.resolve(failure("cancelled", "aborted"));
    if (this.active.size >= this.concurrency && this.queue.length >= this.queueLimit) return Promise.resolve(failure("unavailable", "capacity"));
    return new Promise(resolve => {
      const job: Job = { operation, schema, output, signal, resolve };
      job.abort = () => { void this.finish(job, failure("cancelled", "aborted")); };
      signal?.addEventListener("abort", job.abort, { once: true });
      job.timer = setTimeout(() => { void this.finish(job, failure("unavailable", "timeout")); }, this.deadlineMs);
      this.queue.push(job);
      this.pump();
    });
  }

  private pump(): void {
    while (!this.disposed && !this.uncertain && this.active.size < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.active.add(job);
      try {
        const worker = this.factory();
        job.worker = worker;
        worker.on("message", (message: unknown) => {
          if (!message || typeof message !== "object" || Array.isArray(message)) return void this.finish(job, failure("unavailable", "malformed-reply"));
          const reply = message as Record<string, unknown>;
          if (reply.status === "valid" && Object.keys(reply).length === 1) return void this.finish(job, { status: "valid" });
          const unavailable = job.operation === "validate" ? ["validation-error", "output-complexity", "output-number-unsupported", "schema-compile", "schema-engine-unsupported", "string-uniqueness-unsupported"] : ["schema-engine-unsupported"];
          if (reply.status === "unavailable" && typeof reply.reason === "string" && unavailable.includes(reply.reason) && Object.keys(reply).length === 2) return void this.finish(job, failure("unavailable", reply.reason));
          const schemaReasons = ["schema-invalid", "schema-keyword", "schema-format", "schema-reference", "schema-prototype-key", "schema-prototype-keyword", "schema-multiple-of-unsupported", "schema-ref-siblings", "schema-format-unsupported", "async-schema"];
          const reasons = job.operation === "prepare" ? schemaReasons : ["invalid-json", "schema-mismatch"];
          if (reply.status === "invalid" && typeof reply.reason === "string" && reasons.includes(reply.reason) && Object.keys(reply).length === 2) return void this.finish(job, failure("invalid", reply.reason));
          void this.finish(job, failure("unavailable", "malformed-reply"));
        });
        worker.on("error", () => { void this.finish(job, failure("unavailable", "worker-error")); });
        worker.on("exit", () => { void this.finish(job, failure("unavailable", "worker-exit")); });
        worker.postMessage({ operation: job.operation, schema: job.schema, output: job.output });
      } catch { void this.finish(job, failure("unavailable", "worker-start")); }
    }
  }

  private finish(job: Job, result: Outcome): Promise<void> {
    if (!job.completion) job.completion = Promise.resolve().then(() => this.complete(job, result));
    return job.completion;
  }

  private async complete(job: Job, result: Outcome): Promise<void> {
    if (job.timer) clearTimeout(job.timer);
    if (job.abort) job.signal?.removeEventListener("abort", job.abort);
    const queued = this.queue.indexOf(job);
    if (queued !== -1) this.queue.splice(queued, 1);
    if (job.worker) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([job.worker.terminate(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("termination timeout")), 2000); })]);
        job.worker.removeAllListeners();
      } catch {
        this.uncertain = true;
        result = failure("unavailable", "cleanup-uncertain");
      } finally { if (timer) clearTimeout(timer); }
    }
    if (!this.uncertain) this.active.delete(job);
    job.resolve(result);
    if (this.uncertain) {
      for (const queuedJob of [...this.queue]) void this.finish(queuedJob, failure("unavailable", "cleanup-uncertain"));
    } else this.pump();
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.disposed = true;
      const jobs = [...this.queue, ...this.active];
      this.disposal = Promise.all(jobs.map(job => this.finish(job, failure("cancelled", "disposed")))).then(() => {
        if (this.uncertain) throw new Error("Validator worker termination could not be confirmed");
      });
    }
    return this.disposal;
  }
}
