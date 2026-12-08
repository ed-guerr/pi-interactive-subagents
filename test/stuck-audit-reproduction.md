# Stuck audit lifecycle reproduction

Run the deterministic reproduction (no model requests or real terminal backend):

```sh
node --test --test-name-pattern='stuck audit session reproduction|single-tool correlated reply contract|missing-pane .* acceptance|uncertain widget dismissal' test/test.ts
```

## Diagnosed historical sequence

The child asked a native correlated question before its final answers. Its
persisted question remained `pending`. The parent's recorded question notice
advertised the older `subagent_message({ name, message })` syntax, without a
question ID or native delivery. Recorded replies reported terminal steering;
they appeared in the child's history, but never answered its durable question.
This is evidence of a parent/child protocol mismatch, not a provider hang.
The exact resident parent revision is not established.

The child's question guard consequently continued to suppress auto-exit.
The parent later closed the pane directly. The child recorded shutdown, but
the parent kept showing an active child and referring to the removed pane.

## Coverage and expected result

The replay calls production question registration, native receiver, input,
agent-end, steering, mux polling, watcher, cached inspection and widget rendering
code. SDK events/transport and terminal observations are fixtures. Historical
terminal inputs deliberately use the low-level transport primitive, bypassing
the newly enforced parent message gate; raw terminal text must remain unable to
answer a correlated question.

1. **Causal replay:** create a real correlated question, deliver three ordinary
   terminal inputs and final answers. The durable question remains pending and
   shutdown is never requested. Preserving correlation is an intentional safety
   property, so this must pass rather than demand unsafe auto-exit.
2. **Positive control:** deliver the exact native correlated reply to that same
   parked worker and observe it through the receiver. The question becomes
   answered and the next final answer requests shutdown. No reset/new worker.
3. **Fixed terminal boundary:** the parent terminal-steering handler refuses a
   further message before injection and exposes the exact pending question ID
   and a corrected invocation. This replaces the original failing assertion
   about a misleading acknowledgement with a stronger zero-delivery assertion.
4. **Fixed missing-pane boundary:** replay the historical Rex probe's collapsed
   `null` result and failed screen capture, with final assistant text and a
   shutdown/done activity record already present. After 60 virtual seconds the
   watcher stops active polling and retains an inspectable uncertain attempt,
   without inventing successful process exit or deleting ownership.
   Cancellation happens only in teardown, after the automatic-settlement checks.

The separate single-tool contract suite exercises registered parent tools and
production child handlers/receiver: questionId-only and explicit-native replies,
prepublication refusal with exact recovery, a question arising after preflight,
terminal/native conflicts, duplicate and invalid IDs, external/finished targets,
read-only lookup, and malformed/partial/unsafe persisted records. A pending
question cannot be answered by an ordinary message. Pi tool messaging is now
native-only, so there is no terminal check/injection race. External CLI terminal
injection remains unconfirmed; explicit native replies remain compatible.

The original missing-pane regression and additional acceptance tests failed
before the lifecycle fix. They must pass without caller cancellation or weaker
assertions; fixing messaging alone was insufficient.

## Missing-pane tests-first acceptance

The `missing-pane Rex adapter acceptance` suite calls the real production Rex
adapter in a subprocess with a private fixture executable and no ambient Rex
environment. It distinguishes a running child, numeric zero/nonzero exits,
childless unknown observation, confirmed block absence, backend failure, a
missing CLI executable, malformed JSON and an invalid numeric exit code.
Missing CLI/server availability must not be mistaken for a missing child pane.
The probe vocabulary includes `missing`; infrastructure and malformed
responses remain actionable errors rather than collapsing to `null`. Both known
exact-target absence diagnostics are tested, including the `session scope:` form
observed in the disposable live smoke. Another target's absence is not proof
that this pane is missing.

The `missing-pane observation acceptance` suite runs the production poller,
watcher, runtime inspection and rendering with controlled time and persisted
workspace claims and delegation reservations. It covers:

- Continuous missing/unknown observations and repeated probe exceptions: allow
  recovery first, then settle uncertain by 60 virtual seconds without abort.
  Retain the specific failure context, ownership and no-success notification.
- Transient failures, including a thrown adapter error: recover without
  abandoning the child. Known-running observations and successful screen
  capture reset the loss streak; separated short outages must not accumulate
  into a lifetime timeout. Screen readability is not process-exit evidence.
- Numeric exit during recovery: normal completion and ownership release once,
  preserving zero/nonzero process codes.
- Cancellation: immediate settlement without advancing the clock, ownership
  retained and no further polling after virtual time advances.
- Late numeric exit after replacement: reject old publication admission and
  preserve the replacement and original ownership. Existing watcher tests also
  cover late completion after shutdown/retention and replacement during finish.

The fix classifies observations in the Rex adapter and gives one-phase probing
60 seconds of continuous observation loss before the existing watcher failure
path retains uncertain tracking/ownership. Individual backend calls remain
bounded; the grace is checked between calls, not a hard wall-clock SLA.
Successful observation resets the window. The separate sidecar exit-confirmation
grace remains unchanged. Backends without an exit probe keep their existing
behaviour. No live backend/model operations are part of these unit tests.

The `uncertain widget dismissal` suite calls the registered parent UI command
and actual widget factory/clear operation. It checks last-row removal, mixed-row
counts, restoration, parent-scoped bulk actions, invalid/active/ambiguous targets,
escaped names, replacement identity and child/no-UI restrictions. Tracking,
status, stored ownership fixture, child-count and control guards remain unchanged
when a row is hidden. Dismissal is neither reconciliation nor resource release.

These deterministic boundary tests are not full Pi/Rex end-to-end certification.
They do not depend on the original session, installation paths, personal agent
profiles or credentials. They do not establish that Pi's own shutdown handler
failed: the question guard prevented that request in the reproduced sequence.
Do not fix this by accepting ordinary guidance as a correlated reply or treating
pane disappearance as successful completion.
