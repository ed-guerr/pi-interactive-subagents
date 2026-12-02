// Validate Ajv 8.18's reference-table representation before inspecting targets.
export function referencedSchemas(validate) {
  const root = validate.schemaEnv?.root;
  if (!root || !root.refs || typeof root.refs !== "object" || Array.isArray(root.refs)) throw new Error("unexpected Ajv reference state");
  const targets = [];
  for (const ref of Object.values(root.refs)) {
    if (typeof ref === "boolean") { targets.push(ref); continue; }
    if (!ref || typeof ref !== "object" || Array.isArray(ref) || !Object.hasOwn(ref, "schema") || !Object.hasOwn(ref, "root")) throw new Error("unexpected Ajv reference target");
    const schema = ref.schema;
    if (typeof schema !== "boolean" && (!schema || typeof schema !== "object" || Array.isArray(schema))) throw new Error("unexpected Ajv reference target");
    targets.push(schema);
  }
  return targets;
}

// Called after JSON.parse has established syntax. JSON numbers must survive the
// JavaScript decimal round-trip exactly; quoted strings are never inspected.
function normalized(text) {
  let i = 0, sign = "";
  if (text[i] === "-") { sign = "-"; i++; }
  const e = text.slice(i).search(/[eE]/);
  const end = e < 0 ? text.length : i + e;
  const mantissa = text.slice(i, end);
  const point = mantissa.indexOf(".");
  let digits = mantissa.replace(".", "").replace(/^0+/, "");
  if (!digits) return "0";
  const exponentText = end === text.length ? "0" : text.slice(end + 1);
  const exponentDigits = exponentText.replace(/^[+-]?0*/, "");
  // A nonzero number with such an exponent cannot round-trip to a finite double.
  if (exponentDigits.length > 6) return undefined;
  let exponent = Number(exponentText) - (point < 0 ? 0 : mantissa.length - point - 1);
  const trailing = digits.match(/0+$/)?.[0].length ?? 0;
  if (trailing) { digits = digits.slice(0, -trailing); exponent += trailing; }
  return `${sign}${digits}e${exponent}`;
}

export function hasUnsupportedNumbers(text) {
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i++] === '"') break;
      }
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      const start = i++;
      while (i < text.length && /[0-9eE+.-]/.test(text[i])) i++;
      // Bound temporary copies and work on pathological single number tokens.
      if (i - start > 4096) return true;
      const token = text.slice(start, i);
      const number = Number(token);
      if (!Number.isFinite(number) || normalized(token) !== normalized(String(number))) return true;
    } else i++;
  }
  return false;
}
