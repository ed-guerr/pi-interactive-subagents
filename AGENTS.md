# Development guidance

## Scope and approach

- If local `orchestration.md` or `development-status.md` notes exist, read them before continuing coordinated development. Reconcile recorded branch, commit, child activity, and test evidence with current reality before acting; notes are not proof that work is running or permission to relaunch uncertain work.

- Diagnose before changing code: reproduce the issue where practical, trace the relevant execution path, and identify the likely cause. Explain uncertainty rather than patching symptoms or adding speculative retries.
- Make the smallest coherent change. Avoid unrelated cleanup, speculative features, and new dependencies without a concrete need. Ask before materially expanding scope.
- Separate behavior-preserving refactors from behavior changes. Add characterization tests where existing behavior is insufficiently covered.
- Read the relevant installed Pi SDK/extension documentation and examples before integration changes. Verify APIs against the installed version; do not assume upstream and local APIs match.

## Robust error handling

Error handling is part of the feature contract, not an afterthought.

- Identify failure modes before implementation: invalid input, unavailable backends, missing or malformed files, partial writes, process exits, timeouts, cancellation, duplicate events, and restart gaps.
- Validate external input and persisted records at boundaries. Reject invalid or unsupported requests with actionable errors; never silently substitute a weaker execution mode, broader permissions, or an unsafe default.
- Catch errors at boundaries that can recover, translate, or report them meaningfully. Avoid blanket catch-and-ignore blocks. Treat expected absence separately from permission errors, corrupt data, and infrastructure failures.
- Preserve the original cause and useful context: operation, run/child/attempt identity, backend, and safe artifact references. Error messages should explain what failed, what remains uncertain, and the next safe action. Never include credentials, full environments, or unnecessary prompt content.
- Best-effort behavior must be explicit. Cosmetic failures may be nonfatal, but do not hide failures affecting delivery, persistence, ownership, permissions, or completion. Bound and deduplicate repeated diagnostics without erasing the underlying failure.
- Distinguish process exit, agent outcome, message acceptance, verification outcome, cancellation, and unknown state. Never report success merely because a process exited or a message was written to an inbox.
- Use bounded deadlines for operations that can hang. Propagate cancellation and release owned resources on success, failure, timeout, and abort. Cleanup failures must not mask the primary failure or cause deletion of uncertain work.
- Retry only when justified by a known transient failure and safe operation semantics, with bounded attempts. Never blindly retry uncertain mutations, child launches, commits, or external side effects. Reconcile or pause when the outcome is ambiguous.
- Add tests for important failure and recovery paths, not only the happy path. An error path should leave an inspectable, honest state.

## Testing and verification

- Define a short acceptance checklist in terms of observable product behavior and high-consequence failures before expanding tests. Test depth should follow user risk, not the number of internal branches or conceivable interleavings.
- Prefer representative end-to-end workflows plus focused regressions for data loss, wrong-target actions, permission widening, misleading completion, and cancellation failures. Do not exhaustively enumerate minor timing permutations without a concrete reason.
- For integration changes, seek an early, explicitly authorized real-product smoke test in a disposable environment. Synthetic SDK/backend fixtures complement that evidence; they do not replace it or justify indefinitely postponing it. If live testing is not authorized, report that limitation rather than building an increasingly elaborate substitute.
- If verification needs substantial new infrastructure, compare its cost with a smaller supervised product test and ask before expanding scope. Defects introduced in a new harness do not automatically make completing that harness a product release prerequisite.
- Keep experimental harness preservation separate from release acceptance. A clearly labeled WIP snapshot may retain incomplete work and known gaps with explicit approval; it must not enable live entrypoints or imply integration success.
- Reuse evidence for unchanged relevant code. Rerun checks invalidated by relevant changes or concrete findings, not merely to refresh administrative records. Documentation-only changes do not invalidate runtime evidence.
- For bug fixes, add a failing regression test before the fix where practical. Confirm it fails for the intended reason. For features, define observable behavior and tests before implementation.
- Tests must not depend on personal agent profiles, installed optional extensions, credentials, home-directory contents, or live services unless explicitly designated integration tests. Isolate configuration and use temporary fixtures.
- Prefer explicit events/conditions and bounded deadlines over arbitrary sleeps. Use controlled clocks or narrow dependency injection where appropriate.
- Prioritize consequential races such as early replies, duplicate delivery, cancellation during tools, partial persistence, unexpected exits, missing artifacts, and restart reconciliation. Cover representative failure boundaries; expand only when a defect, supported guarantee, or material user risk warrants it.
- Run checks proportionate to the change. Use focused tests for local changes and the full unit suite when shared behavior is affected; agree on affected backend integration and interactive smoke checks early rather than treating them as the final step after exhaustive simulation. Preserve all execution permissions and isolation requirements. Documentation-only changes do not require runtime tests.
- `npm test`: unit suite (`test/test.ts`). This is not every test file or backend integration coverage.
- `npm run test:integration`: real-agent lifecycle/backend tests; requires an available model and Rex/tmux environment. Use a disposable environment without unrelated active orchestration.
- `git diff --check`: whitespace/error check before committing.
- This package currently has no dedicated typecheck or lint script. Do not claim those checks passed unless actually configured and run.
- Report exact checks run, results, untested backends, and remaining uncertainty. Do not weaken assertions simply to make a test pass.

## Architecture and code quality

- Preserve ordinary delegation behavior by default. Workflow steps and ordinary subagents should share runtime primitives, not independent implementations of the same lifecycle.
- Keep terminal-specific behavior behind backend interfaces. Keep UI rendering, process control, orchestration, and persistence responsibilities separate where practical.
- Avoid duplicated lifecycle logic, boolean-heavy APIs, hidden mutable global state, oversized modules, and broad exception swallowing. Address smells relevant to the change; do not undertake unrelated rewrites.
- Introduce abstractions around demonstrated shared behavior, not hypothetical future extensibility. Prefer explicit types and state transitions over loosely related flags.
- Keep side effects explicit and testable. Prefer narrow adapters/dependency injection over a growing test-only public API.
- Every timer, watcher, listener, process, and temporary resource needs an owner and a cleanup path. Removing a pane is not proof that its process or descendants have stopped.
- Document and test relevant state-transition invariants. Guard against late events from prior attempts and repeated completion/cleanup events.

## Safety and compatibility invariants

- Preserve child tool restrictions and resolved loadouts across spawn and resume. Never escalate permissions to work around failure.
- Backend/runner capabilities may differ. Reject unsupported operations clearly rather than silently pretending native Pi and external CLI children have equivalent guarantees.
- Message receipts describe confirmed transport/runtime state, not model understanding or exactly-once effects. Unrelated guidance must not accidentally resolve a correlated question.
- Persisted formats need validation and explicit schema/version handling. Use atomic replacement where appropriate, preserve prior attempts, and handle interrupted writes conservatively.
- Managed writer coordination is not OS isolation. Verify ownership before destructive cleanup and preserve work when ownership or outcome is uncertain.
- A checkpoint request is best effort; cancellation may leave partial mutations. Resume is not rollback. Do not automatically merge or retry uncertain writing work.
- Passing checks proves only that the configured checks passed against the observed state. Later relevant mutations invalidate earlier evidence.

## Git, privacy, and completion

- Develop on feature branches. Use focused Conventional Commit messages, such as `fix(runtime): preserve cancellation outcome` or `test(messaging): cover early replies`.
- Commit or push only when requested or explicitly authorized. Do not rewrite published history, force-push, or perform destructive Git cleanup without approval.
- Review staged diffs for scope, accidental test weakening, generated artifacts, outdated documentation, secrets, and personal paths before committing. Preserve upstream attribution and licensing.
- Keep machine-specific setup and operational details in locally excluded notes, not public documentation. Local exclusion is not encryption or a backup.
- Do not reload, promote, switch, cancel, or modify active daily installations without approval. Use controlled development/test environments and avoid changing code underneath active child work.
- On completion, summarize what changed, verification actually performed, and limitations or follow-up risks. Clearly distinguish implemented behavior from future plans.
