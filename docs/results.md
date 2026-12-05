# Results and structured output

[← README](../README.md) · [Lifecycle](lifecycle.md) · [Compatibility](compatibility.md)

## Saved attempt handoffs

Initial and resumed attempts publish private, versioned records under `<child-session>.results/` before attempting a parent notification. Each attempt retains its own envelope and, when available, an output file. Notifications carry a bounded summary and result/session references, not the full output in their details. Resume output is restricted to the new attempt.

| Record | Limit / behaviour |
| --- | --- |
| Summary | 8 KiB UTF-8 |
| Envelope | 64 KiB |
| Output copy | 16 MiB; larger output is marked overflow, not silently presented as complete |
| CLI capture | May be incomplete; not equivalent to a full native transcript |

Use the original session reference when an output copy overflows or is unavailable. Records are not automatically deleted. Preserve them after uncertain failures; partial or conflicting records are retained rather than silently repaired.

A durable notification intent records an **attempt**, not confirmed delivery or model acceptance. A crash or send error can leave notification delivery uncertain; duplicate callbacks do not automatically resend. There is no dedicated result-retrieval tool or replay scheduler.

## What the evidence means

| Evidence | Does not establish |
| --- | --- |
| Native message `runtime-observed` | Model understanding, transcript persistence or later execution |
| Response available | Correct work, successful tests or process/descendant exit |
| Reported exit code | Verified OS process exit |
| Structured result `valid` | Task correctness, workspace safety or passing checks |
| Watcher cancellation | Child termination |

Missing output is unknown; provider/runtime failure is failed. Workspace and check verification are unavailable unless separately established. Inspect the result's outcome, evidence and references rather than treating a completion notification as unconditional success.

## Requesting structured output

See the [launch example](../README.md#results-and-optional-structured-output). `outputSchema` is optional JSON text on `subagent`, not an agent-frontmatter field. It is supported only for native Pi children.

The runtime prepares the schema **before dispatch** and instructs the child to finish with one JSON value, without Markdown or extra text. Invalid, unsupported or unavailable schemas fail closed: no unstructured fallback is launched. This instruction is not a guarantee that the model will comply.

Each completed attempt is checked against the retained schema using that attempt's final assistant text. The result record's `verification` includes a schema digest and a status:

| Status | Meaning |
| --- | --- |
| `valid` | Parsed output matched the accepted schema |
| `invalid` | Invalid JSON or schema mismatch |
| `unavailable` | Missing/unsupported evidence, resource limits or infrastructure prevented a reliable answer |
| `cancelled` | Validation was cancelled |

Non-valid outcomes include a reason. Output is not silently repaired or coerced; defaults are not inserted and extra fields are not removed to make validation pass.

A finished child's resume retains its original schema and resolved tool restrictions even if the definition changes. Each attempt is validated separately. Nested children need their own explicit `outputSchema`; it is not inherited. Missing, unsafe or mismatched retained contract data blocks resume rather than downgrading it.

## Supported schema boundary

The validator accepts a bounded subset of JSON Schema draft-07 through pinned Ajv 8.18.0 and `ajv-formats`. It is not a promise of unrestricted draft-07 support.

- Schema JSON text and its canonical form are limited to **32 KiB**, depth **64**, and **10,000** traversed values. If supplied, `$schema` must be `http://json-schema.org/draft-07/schema#`.
- Output validation is limited to **16 MiB**, depth **256**, and **1,000,000** traversed values. Validation runs in bounded workers with deadlines; limits and engine failures are not successful validation.
- Unknown keywords/formats, asynchronous schemas and unresolved references are rejected. References are not fetched from the network. Local pointers, named anchors and nested `$id` scopes are supported when resolved by the installed validator.
- A `$ref` with validation-keyword siblings is rejected because the backend does not reliably implement draft-07's ignored-sibling behaviour.
- `multipleOf` and the formats `int64` and `float` are rejected: the backend can misclassify floating-point multiples, accept out-of-range integers or fail to enforce the format.
- JSON numbers that do not survive an exact decimal round-trip through JavaScript, or have tokens longer than **4096 characters**, are unsupported. Unsupported output numbers produce `unavailable`, not a potentially false `invalid` or `valid`.

### Prototype-key and equality safeguards

Prototype-named schema keywords are rejected, as are `__proto__` keys in schema maps named `properties`, `patternProperties`, `dependencies`, `definitions` or `$defs`. Referenced literal data is screened when used as a schema; ordinary literal data is not.

The worker uses a version- and shape-guarded adapter for Ajv's JSON equality function. Ajv's optimized string `uniqueItems` path can miss duplicate `"__proto__"` strings. If such a schema is present and output contains that duplicate in any array, evaluation is `unavailable`, even when the array is unrelated to that schema location. Other strings and prototype-named output object fields remain supported.

These restrictions avoid false validation claims. The registry, saved loadout and contract artifacts are local coordination records, not OS isolation or durable exclusive ownership across restarts or multiple parents. See [uncertainty and recovery](lifecycle.md#uncertainty-and-recovery).
