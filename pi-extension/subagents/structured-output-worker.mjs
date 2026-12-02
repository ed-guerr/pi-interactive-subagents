import { parentPort } from "node:worker_threads";
import { createRequire } from "node:module";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { hasUnsupportedNumbers, referencedSchemas } from "./structured-output-json.mjs";

// Only parsed JSON reaches Ajv's equality function. Never call properties on
// data as methods: keys such as constructor and valueOf are ordinary data.
function jsonEqual(a, b) {
  const stack = [[a, b]];
  while (stack.length) {
    const [x, y] = stack.pop();
    if (x === y) continue; // includes -0 and 0
    if (!x || !y || typeof x !== "object" || typeof y !== "object") return false;
    const array = Array.isArray(x);
    if (array !== Array.isArray(y)) return false;
    const keys = Object.keys(x);
    if (keys.length !== Object.keys(y).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(y, key)) return false;
      stack.push([x[key], y[key]]);
    }
  }
  return true;
}

// Ajv's keyword modules dereference this CommonJS export at compile time.
// Each job owns a separate worker/module cache; no parent or prototype is changed.
function installJsonEquality() {
  const require = createRequire(import.meta.url);
  const runtimePath = require.resolve("ajv/dist/runtime/equal");
  const ajvRequire = createRequire(runtimePath);
  const runtime = require(runtimePath);
  const original = ajvRequire("fast-deep-equal");
  if (require("ajv/package.json").version !== "8.18.0" || ajvRequire("fast-deep-equal/package.json").version !== "3.1.3" ||
      runtime.default !== original || original.code !== 'require("ajv/dist/runtime/equal").default' ||
      !Object.getOwnPropertyDescriptor(runtime, "default")?.writable) throw new Error("unsupported Ajv equality adapter");
  jsonEqual.code = original.code;
  runtime.default = jsonEqual;
  if (runtime.default !== jsonEqual) throw new Error("unsupported Ajv equality adapter");
}

// Inspect only schema-bearing locations. Ajv 8.18's own schema compilation
// resolves references and records their targets in schemaEnv.root.refs when
// inlineRefs is disabled. Those targets are screened after compilation too.
function screenSchema(roots, features) {
  const stack = [...roots], seen = new Set();
  const maps = ["properties", "patternProperties", "dependencies", "definitions", "$defs"];
  const singles = ["additionalProperties", "additionalItems", "contains", "propertyNames", "if", "then", "else", "not"];
  const arrays = ["items", "allOf", "anyOf", "oneOf"];
  const validation = ["type", "const", "enum", "multipleOf", "maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum", "maxLength", "minLength", "pattern", "format", "items", "additionalItems", "maxItems", "minItems", "uniqueItems", "contains", "maxProperties", "minProperties", "required", "properties", "patternProperties", "additionalProperties", "dependencies", "propertyNames", "if", "then", "else", "allOf", "anyOf", "oneOf", "not"];
  while (stack.length) {
    const schema = stack.pop();
    if (!schema || typeof schema !== "object" || Array.isArray(schema) || seen.has(schema)) continue;
    seen.add(schema);
    const items = schema.items;
    if (schema.uniqueItems === true && items && typeof items === "object" && !Array.isArray(items) && items.nullable !== true &&
        (items.type === "string" || (Array.isArray(items.type) && items.type.length === 1 && items.type[0] === "string"))) features.stringUnique = true;
    if (Object.keys(schema).some(key => Object.hasOwn(Object.prototype, key))) return "schema-prototype-keyword";
    // Ajv's floating division can both accept nonmultiples and reject multiples.
    if (Object.hasOwn(schema, "multipleOf")) return "schema-multiple-of-unsupported";
    // ajv-formats 3 treats int64 as any JS integer and float as always valid.
    if (schema.format === "int64" || schema.format === "float") return "schema-format-unsupported";
    // Ajv 8.18 applies type siblings despite its deprecated ignore-ref option.
    if (Object.hasOwn(schema, "$ref") && validation.some(key => Object.hasOwn(schema, key))) return "schema-ref-siblings";
    for (const key of maps) {
      if (!Object.hasOwn(schema, key)) continue;
      const map = schema[key];
      if (!map || typeof map !== "object" || Array.isArray(map)) continue;
      if (Object.hasOwn(map, "__proto__")) return "schema-prototype-key";
      for (const child of Object.values(map)) if (!Array.isArray(child)) stack.push(child);
    }
    for (const key of singles) if (Object.hasOwn(schema, key)) stack.push(schema[key]);
    for (const key of arrays) {
      if (!Object.hasOwn(schema, key)) continue;
      const child = schema[key];
      if (Array.isArray(child)) stack.push(...child); else stack.push(child);
    }
  }
}

function bounded(value, maxDepth, maxNodes) {
  const stack = [[value, 0]];
  let nodes = 0;
  while (stack.length) {
    const [item, depth] = stack.pop();
    if (++nodes > maxNodes || depth > maxDepth) return false;
    if (item && typeof item === "object") {
      for (const v of Object.values(item)) stack.push([v, depth + 1]);
    }
  }
  return true;
}

parentPort.once("message", ({ operation, schema, output }) => {
  let validate;
  try {
    try { installJsonEquality(); } catch { throw new Error("unsupported Ajv equality adapter"); }
    const parsedSchema = JSON.parse(schema);
    var features = { stringUnique: false };
    let unsupported = screenSchema([parsedSchema], features);
    if (unsupported) return parentPort.postMessage(operation === "prepare" ? { status: "invalid", reason: unsupported } : { status: "unavailable", reason: "schema-compile" });
    const ajv = new Ajv({ strict: true, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false, $data: false, validateFormats: true, ownProperties: true, inlineRefs: false, logger: false });
    addFormats(ajv);
    validate = ajv.compile(parsedSchema);
    unsupported = screenSchema(referencedSchemas(validate), features);
    if (unsupported) return parentPort.postMessage(operation === "prepare" ? { status: "invalid", reason: unsupported } : { status: "unavailable", reason: "schema-compile" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "unexpected Ajv reference state" || message === "unexpected Ajv reference target" || message === "unsupported Ajv equality adapter") return parentPort.postMessage({ status: "unavailable", reason: "schema-engine-unsupported" });
    const reason = message.includes("unknown keyword") ? "schema-keyword" :
      message.includes("unknown format") ? "schema-format" :
      message.includes("can't resolve reference") ? "schema-reference" : "schema-invalid";
    return parentPort.postMessage(operation === "prepare" ? { status: "invalid", reason } : { status: "unavailable", reason: "schema-compile" });
  }
  if (validate.$async) return parentPort.postMessage(operation === "prepare" ? { status: "invalid", reason: "async-schema" } : { status: "unavailable", reason: "schema-compile" });
  if (operation === "prepare") return parentPort.postMessage({ status: "valid" });
  try {
    let value;
    try { value = JSON.parse(output); } catch (error) {
      if (error instanceof SyntaxError) return parentPort.postMessage({ status: "invalid", reason: "invalid-json" });
      throw error;
    }
    if (hasUnsupportedNumbers(output)) return parentPort.postMessage({ status: "unavailable", reason: "output-number-unsupported" });
    if (!bounded(value, 256, 1000000)) return parentPort.postMessage({ status: "unavailable", reason: "output-complexity" });
    // Ajv's optimized string uniqueItems index uses {}, whose __proto__ setter
    // drops writes. Restrict only data that could trigger that specific false pass.
    if (features.stringUnique) {
      const stack = [value];
      while (stack.length) {
        const item = stack.pop();
        if (!item || typeof item !== "object") continue;
        let protoCount = 0;
        for (const child of Object.values(item)) {
          if (Array.isArray(item) && child === "__proto__" && ++protoCount > 1) return parentPort.postMessage({ status: "unavailable", reason: "string-uniqueness-unsupported" });
          stack.push(child);
        }
      }
    }
    const result = validate(value);
    if (typeof result !== "boolean") return parentPort.postMessage({ status: "unavailable", reason: "validation-error" });
    parentPort.postMessage(result ? { status: "valid" } : { status: "invalid", reason: "schema-mismatch" });
  } catch {
    parentPort.postMessage({ status: "unavailable", reason: "validation-error" });
  }
});
