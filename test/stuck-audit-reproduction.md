# Stuck audit lifecycle reproduction

Run the deterministic reproduction (no model requests or real terminal backend):

```sh
node --test --test-name-pattern='stuck audit session reproduction|single-tool correlated reply contract' test/test.ts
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
4. **Still failing, separate missing-pane issue:** replay the Rex probe's current
   `null` result and failed screen capture, with final assistant text and a
   shutdown/done activity record already present. After 60 virtual seconds the
   watcher must stop active polling and retain an inspectable uncertain attempt,
   without inventing successful process exit or deleting ownership. The deadline
   is a proposed acceptance criterion, not an implemented product guarantee.
   Cancellation happens only in teardown, after the failing assertion.

The separate single-tool contract suite exercises registered parent tools and
production child handlers/receiver: questionId-only and explicit-native replies,
prepublication refusal with exact recovery, a question arising after preflight,
terminal/native conflicts, duplicate and invalid IDs, external/finished targets,
read-only lookup, and malformed/partial/unsafe persisted records. A pending
question cannot be answered by an ordinary message. Pi tool messaging is now
native-only, so there is no terminal check/injection race. External CLI terminal
injection remains unconfirmed; explicit native replies remain compatible.

The missing-pane regression is deliberately left red: this messaging fix does
not repair observation-loss reconciliation. Do not skip it or treat the full
unit suite as passing while it remains unresolved.

These deterministic boundary tests are not full Pi/Rex end-to-end certification.
They do not depend on the original session, installation paths, personal agent
profiles or credentials. They do not establish that Pi's own shutdown handler
failed: the question guard prevented that request in the reproduced sequence.
Do not fix this by accepting ordinary guidance as a correlated reply or treating
pane disappearance as successful completion.
