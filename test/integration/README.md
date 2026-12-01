# Integration foundations (not ready for live execution)

The legacy integration suites have been removed. The live entry files remain
explicit skips until a separate adapter wires the scenario APIs below. An unconfigured run skips; explicit configuration uses the
absolute JSON path in `PI_INTEGRATION_CONFIG`, validates it, and then errors
because the separate adapter is missing. Invalid configuration errors earlier. Do not bypass the gate: a separate
reviewed owned-context adapter and preflight must create/attest disposable Rex or
tmux contexts and prove the private shim and pinned executable are used inside
server-created panes. Host PATH is not proof. No real Pi/backend/model coverage is
claimed by these fixtures.

## Owned Rex preparation (inert only)

`prepareOwnedRexPlan` exclusively creates a private context with a versioned
nonce journal, routing wrappers, an empty Lua configuration and empty block
plugin directory. It returns a frozen foreground `server run` plan and a narrow
bootstrap environment without `REX_BLOCK` or ambient server selection; it never
executes Rex, Node or the anchor. The supplied profile is separate and is never
read, copied or deleted. A failure or duplicate setup retains the context; do
not replay it or infer cleanup authority. The existing no-input/no-child anchor
is copied and hash-pinned unchanged; its handshake contains only version, run,
nonce and PID, not actual backend anchors, PATH or interpreter identity.

The plan is not a server, socket, pane or process ownership attestation. Private
configuration and network intent do not prove isolation. A later separately
reviewed lifecycle must revalidate paths, fingerprints and environment, join
actual process and block metadata to the nonce handshake, and attest pane PATH
and executable use. Hashes do not freeze files or dynamic dependencies. No Rex
runtime, Pi model or parent integration coverage is claimed here.

## Optional Rex anchor consumer preparation

`prepareOwnedRexPlan` optionally accepts `anchorConsumer: { version: 1,
lifetimeMs }` (integer 1000–120000). This stages the controlled consumer,
its sibling runner, and an exact private configuration, with a separate
attested `anchor-bin`. The ordinary server/driver PATH still uses the original
unattested bin. Omission preserves the legacy anchor and artifacts. Opt-in run
IDs cannot contain dots; they are rejected rather than rewritten.

`verifyOwnedRexPlan` checks the same process-local provenance and pinned bundle
used by the existing server controller. Neither preparation nor verification
launches the anchor or produces a receipt. The bundle is not evidence of actual
Rex block binding, attached cleanup, ownership, isolation, or model execution;
a separately reviewed adapter and live preflight remain necessary. Retain partial
contexts on failure; no adoption or repair is provided.

`buildOwnedRexAnchorSessionRequest` re-verifies an opt-in plan and returns a
frozen, single-window terminal request using the dedicated anchor bin. It reads
pinned files during verification but does not create a session, launch anything,
or grant execution or cleanup authority; repeated builds are not launch permits.
The request has unit-fixture coverage only: native handling of its options,
actual anchor execution and backend binding remain unexercised.

## Rex server identity controller (synthetic fixtures only)

`startOwnedRexServer` claims a plan prepared in the same process, starts its
foreground root and joins the selected Unix socket and fixed, direct `whoami`
metadata client to that root PID. It pins the selected instance and host for
subsequent serialized inspection and guarded idle close. It does not create a session
or driver context, or delete artifacts. Close revalidates ownership and identity,
persists intent, and issues at most one fixed `server.stop` with `if_idle: true`.
An empty acknowledgement, the original foreground root's successful observed exit,
and persisted completion are all required within the deadline. A repeated successful
close returns a cached receipt, not a fresh liveness observation. Unknown outcomes
retain the claim and artifacts; they are not safely retried or adopted.
Metadata-client records distinguish a spawn failure without a PID (`not-started`),
an observed direct-root `exit` (`exited`), and an unconfirmed root (`unknown`).
Stream close alone is not exit evidence; neither a root exit nor client signalling
proves descendant exit. The prepared plan is process-local and cannot be adopted
or resumed after a restart.

The documented atomic idle guard checks sessions (including pending creation and
closure) and other connected clients and refuses later connections once stopping;
this is a backend contract, not live proof or OS isolation against same-UID actors.
Use assumes a managed private context without unrelated work. This partial controller
has only synthetic fixture evidence; live use requires separate review and a frozen,
explicitly authorized preflight. Direct metadata queries do not attest the private client shim, peer process tree,
no-fallback behavior, pane environment or frozen dynamic dependencies. The
profile is neither copied nor cleaned. Live Rex, Pi, model, and parent evidence
remain separate gates.

The opt-in controller operation `createAnchorSession` persists creation intent before
at most one fixed `session.create` dispatch, validates its receipt and reattests the
server before persisting and returning that historical receipt. Failure retains an
unknown outcome without automatic retry or cleanup. The receipt is not Node readiness,
anchor binding, current liveness, or model success; it is not restart adoption or
live backend evidence. Legacy plans reject creation without disabling inspection or
atomic idle close.

## Controlled Rex anchor consumer (fixture only)

`owned-rex-anchor.mjs <state>/anchor-config.json` is an inert-on-import,
no-input/no-child Node fixture. The mode-0600 config in an owned canonical
mode-0700 state directory has exactly `version`, `runId`, `nonce`, `nodePath`,
`nodeSha256`, `runnerSha256`, `privateBin`, `home`, `cwd`, and `lifetimeMs`
(1000–120000). The three directories are canonical owned mode-0700. Invoke it
through the separately prepared attested Node wrapper; the state directory is
also its producer receipt directory. Before readiness it validates both retained
hard links, the producer identity and current PID, Node and runner hashes, and
actual cwd, HOME and first PATH entry. The bounded actual `REX_BLOCK` is recorded,
not supplied as an expected backend identity.

It exclusively creates and retains `anchor-ready.tmp`, then hard-links it to
`anchor-ready.json`, with only version, run, nonce, actual PID, Node and runner
pins, cwd, PATH-first/HOME-match facts and Rex block. It watches for
`anchor-release.json`, an atomically published owner-mode-0600 record with exactly
version, run, nonce and the original PID. Valid release yields normal exit 0;
invalid evidence or I/O yields 1 and expiry yields 2. Artifacts are retained;
no repair, overwrite, process signalling or retry is performed. The watcher is
installed before readiness and the release file is inspected immediately after
publication. Only an absent release at file-open time is a wait condition;
state-directory, read, watch and cleanup failures are faults. The program emits
bounded operation/role and safe error-code categories, not packet contents or
raw error messages. When both an operation and cleanup fail, the module API
preserves both causes. These records are not observed process exit or backend ownership:
a later adapter must independently join the backend-reported original anchor
exit and direct foreground server exit. Same-UID actors, filesystem races and
unpinned dynamic dependencies are not isolated. No real backend execution is
claimed by these fixtures.

## Rex metadata decoder limits

`rex-metadata.ts` is a pure test-only selected-field boundary based on exported
Rex `0.1.0-preview.25`/API 24 schemas and the CLI `whoami` envelope; only that exact
version is supported, not general Rex compatibility. Fixtures are synthetic.
It checks an explicitly expected canonical Unix endpoint and server identity,
one-anchor create receipt, placed terminal block join and original child PID.
It does not perform I/O, attest the Unix peer or establish server, session or
process ownership. Session membership depends on the caller's separately scoped
request. Missing child with null `last_exit` is unknown; a matching child is only
reported running, and a reported exit (including -1, no code or specific signal)
is neither agent success nor cleanup authority. Foreground and ancestor data
are not substitutes or descendant proof. Future preflight must separately join a
nonce handshake and actual root/server observations. Exported layout rectangles
are normalized fractions, not cell sizes; no geometry conversion is attempted.

## Static configuration API

`validateIntegrationConfig(config, env)` accepts an explicitly supplied parsed
JSON object and environment map; `undefined` means unconfigured even if ordinary
terminal environment variables exist. It runs no executables and reads no profile
contents. Version 1 shape (all paths absolute and already existing):

```json
{
  "version": 1,
  "backend": "rex",
  "runId": "unique-run-id",
  "cli": { "path": "/absolute/pinned/executable", "sha256": "64-lowercase-hex-digits" },
  "model": "provider/exact-model",
  "profile": "/absolute/operator-supplied-profile-directory",
  "source": { "root": "/absolute/frozen-snapshot", "revision": "explicit-revision", "manifest": "/absolute/source-manifest.json" },
  "artifactDir": "/absolute/isolated-artifact-directory",
  "fixtureDir": "/absolute/isolated-fixture-directory",
  "contextManifest": "/absolute/owned-context-manifest.json"
}
```

The source manifest is `{ "version": 1, "revision": "...", "files":
{ "pi-extension/subagents/index.ts": "<sha256>", ... } }`. It must hash every
ordinary file recursively under `pi-extension/subagents`, plus any other source
members the operator elects to pin. Paths are slash-separated relative paths;
absolute, dot/traversing and symlink members are rejected. The root must be
separate from the current checkout. Source, supplied profile, artifact and fixture
directories must be pairwise non-overlapping, and artifact/fixture directories
must be outside the active checkout. The CLI and manifests must not be inside
the supplied profile. The CLI must be executable and match its hash. This does not authenticate revision provenance, freeze files,
validate dependencies outside this source tree, or prevent TOCTOU mutation. The
operator must independently freeze and protect the full dependency closure.

Context manifest: `{ "version": 1, "backend": "rex", "runId": "...",
"anchors": { "REX_BLOCK": "..." } }`. For tmux use `"backend": "tmux"`
and exactly `"anchors": { "TMUX": "...", "TMUX_PANE": "..." }`.
Anchors must match the explicit environment map. This is a static consistency
check, not proof of context ownership or isolation. Do not include credentials or
full environments in manifests. Supply a dedicated profile yourself; the harness
must never copy credentials into it or delete it.

## Host

`createTestHost` accepts an explicit initializer and fixture directory, captures
messages before awaiting `session_start`, and provides actual registered-tool
invocation and bounded correlated mailbox waits. Backend-mutating calls are denied
unless an explicit per-invocation guard returns true; a callback is not itself an
attestation. `createFrozenTestHost(config, env, attestMutation?, fixtureToolMember?)`
validates first, then imports the snapshot initializer. Mutations remain denied
without the separate adapter's attestation callback; static validation runs both
before and after that callback. Optional `fixtureToolMember` must be pinned in
the source manifest and is registered as `integration_active_tools`. It does not start a Pi parent
model or prove parent delivery. Message capture failures are recorded as host
faults and block subsequent invocations. Closing the host does not emit production
shutdown or dispose uncertain children. Preserve artifacts and stop when launch,
exit, ownership, capture or cleanup is uncertain. A separate root-child probe,
preflight, strong lifecycle suites and real-parent smoke remain necessary.

## Direct-child probe (fixture evidence only)

`prepareProbe` takes explicit, existing isolated artifact and private-bin
directories, a safe run ID, absolute Node and CLI executables, CLI SHA-256,
operator profile directory, and exact model. It writes a private `pi` shell
shim which invokes `probe-runner.mjs` with that absolute Node path. It does not
copy the profile or credentials. The runner requires token-safe (ASCII letters,
numbers, `_`, `-`, `.`; at most 128 characters) `PI_SUBAGENT_ID` and
`PI_SUBAGENT_NAME`, an absolute `PI_SUBAGENT_SESSION`, the exact resolved
`PI_CODING_AGENT_DIR`, and exactly one matching `--model` argument. Unsupported
names fail closed; they are not silently transformed. It checks the CLI hash
again before spawning. Records contain a SHA-256 of the session path, not the
path, arguments, prompts, or environment.

The wrapper exclusively claims a run lock and attempt record before spawning,
inherits the child's stdio, and records an exit code or signal only on the
actual direct ChildProcess `exit` event. Spawn errors, unconfirmed exits and
persistence failures retain the lock and artifacts. It neither forwards signals
nor kills processes. Its observation does not prove descendant exit; an exit code
is not an agent outcome. A failed duplicate attempt also leaves the run locked.
`readProbe` validates structural and expected identities. `ProbeLaunchGate`
reserves operation, child name and the exact task/follow-up **before command
delivery**, binds a valid started receipt afterward, and reconciles only once
actual root exit is observed and the owned lock is absent. Use one gate for the
entire host lifetime: each same-name attempt must have a distinct nonempty task;
reuse or unsupported/missing correlation is rejected before delivery. Initial and
resumed `subagent_result` events are matched by exact name, session and
`details.task` (the original task remains in effect through question steering).
Early events remain buffered, including unmatched duplicates. This does not
provide exactly-once effects or a durable cross-restart deduplication protocol. The shim records a random lock token and verifies
its file identity and contents before unlinking; this is managed coordination,
not OS isolation. Missing records, pending
records or errors permanently block that in-memory gate. Preserve artifacts and
remaining context on uncertainty; do not retry or manually remove the lock.

This gate is not yet wired to an actual backend adapter or persisted across host
restarts; a new host must not be used to bypass an unresolved run. The shim and
runner themselves, Node, dependencies and filesystem need independent freezing
and ownership controls. Hash checks have a TOCTOU window. A future preflight
must prove the server-created pane actually resolves this private shim; a host
PATH change is not sufficient.

## Private routing primitives (not a live adapter)

`prepareRouting` writes exclusive private `rex` or `tmux`, `node`, and pinned system `bash` and `sh` wrappers, followed by version 1 completion metadata; the encoded wrapper configuration is also version 1, and unsupported or missing versions fail closed. It pins canonical Node and client paths and SHA-256 values, checks the runner and executables again at invocation, and retains partial setup on failure. Rex prepends the owned Unix endpoint, disables autostart and sets a bounded request timeout. The runner also bounds the direct client process; failure or timeout does not establish whether a remote mutation happened. tmux rejects all leading global options and preserves flags following the command. Rex rejects server/autostart/timeout overrides and uppercase `S` short clusters before `--`; this is a conservative supported grammar, not a claim about all Rex parser forms. Arguments after `--` are untouched. Do not use the wrappers to manage servers or bootstrap contexts.

The Node wrapper checks fingerprints then uses POSIX `process.execve` to replace itself with the pinned Node, preserving the direct-child PID and exit/signal semantics; it fails rather than spawning a substitute when execve is unavailable. This requires a Node version and platform supporting that experimental API.

Optionally `prepareRouting` accepts `attestation: { version: 1, runId, nonce, receiptDir }`. The run ID is 1–128 ASCII letters, digits, underscores or hyphens; the nonce is 32 lowercase hexadecimal characters. The receipt directory must already exist, be canonical, owned and mode 0700. On the Node wrapper path only, after pin checks and immediately before exec, the runner exclusively writes mode 0600 `node-producer.tmp`, then exclusively links it as `node-producer.json`. Both names remain on success; any failure retains whatever was created and prevents exec. Existing files are never overwritten, repaired or removed. Shell and backend wrappers validate the descriptor but do not publish. Without the option no receipt artifacts are created.

The version 1 record contains only the run ID, nonce, actual PID, `mode: node`, `phase: before-exec`, pinned Node path and SHA-256, and runner SHA-256. It proves producer entry in a controlled fixture, not successful exec or target readiness; a later consumer must join run, nonce and PID with post-exec readiness. Same-UID forgery, path races and unpinned dependencies remain possible: this is not OS isolation.

`buildRoutingEnvironment` constructs the only explicit environment accepted by `runOwnedDriver`; unspecified driver environments still default to empty. It uses private home/bin, an explicit profile and selected anchors, not ambient environment. PATH contains only the private bin, with no system-directory fallback for managed commands. The explicit shell wrappers pin `/bin/bash` and `/bin/sh` by canonical path and fingerprint; `sh` preserves `/bin/sh` as argv0 for shell compatibility. Setup metadata, wrapper contents, owner/modes and executable hashes are checked when building and validating the driver environment; a missing or non-executable wrapper cannot fall through to a system binary after capture. These checks do not freeze files or eliminate races; shell and Node dependencies are not fingerprinted. Backend discovery uses `sh`, backend calls use `rex` or `tmux`, launch scripts use `bash`, and native launch/resume also require the separately prepared private `pi` probe. The optional Claude runner and arbitrary child tools are not supplied by this routing helper; pane environment and tool availability remain preflight concerns. macOS may itself add a locale marker at process startup. Neither these checks nor fingerprints prove transport isolation, a frozen interpreter/dependency closure, or PATH inside server-created/login-shell panes. A separate controlled preflight must prove those properties before any live test. No profile contents are read or copied. The wrappers do not create or clean up servers, sockets or profiles; preserve context after uncertain outcomes.

## Owned tmux preparation (component A only)

`prepareOwnedTmuxPlan` exclusively creates a new private context root beneath an
existing canonical owner-private directory, with private bin, home, fixture and
state directories. The supplied canonical profile is separate and is never read
or copied. It writes a versioned nonce journal before routing setup and atomically
replaces `preparing` with `prepared` only after setup. Failed or duplicate
preparation retains the context; do not retry or remove uncertain artifacts.
The private explicit tmux config selects a controlled shell without user startup
files for later panes, disables environment updates, retains exited panes, supplies
manual geometry and records the nonce. The anchor itself is a separately pinned,
noninteractive Node fixture, launched as direct multiple argv, not a shell. The returned pinned foreground command and
bootstrap environment are a plan only: preparation and import spawn nothing,
and the journal does not attest a server, socket, pane, process or ownership.
The bootstrap environment has no backend anchors; actual anchors require future
verified metadata. The tmux client wrapper prepends `-N -S <owned-socket>` so
clients cannot autostart a replacement server. Server startup must bypass the
client wrapper using the returned explicit foreground command. Executable hashes
and configuration checks are not protection against subsequent mutation; the
future lifecycle owner must revalidate and handle uncertainty. No live adapter or
cleanup authority is provided by preparation alone.

`startOwnedTmuxContext` adds a single-attempt foreground-server owner. It
revalidates the plan and an exclusive journal claim, then verifies the nonce and
direct-child PID before creating one anchor. It derives anchors from the create
receipt and verifies pane metadata before returning. Its serialized `attest`,
`inspect` and `inspectProgram` methods query only that private server and do
not establish process-tree liveness. Client failure, cancellation, unexpected
exit, malformed metadata, persistence failure or a lost receipt permanently
blocks the context and retains artifacts; no automatic retry or uncertain cleanup
is performed. `close` is only for this metadata-only context: it requires the
anchor to be the sole running pane with the original root PID and validated nonce-bound
fixture handshake. Metadata uses a printable `|` separator with exact field counts;
without a running PID it fails closed. After release, a dead pane may have an empty
PID; the create receipt and unchanged handshake retain the original root identity,
and a conflicting reported PID is rejected. The fixture does not read stdin or spawn children; close
publishes an exclusive atomic nonce/PID-bound release file and sends no terminal
input. It observes the root exit before removing the exact session and observing
the direct server exit. The journal records known identities, observed exit and
bounded unknown category/operation, without arbitrary error text. If persistence
fails the prior journal may remain stale. This is managed coordination, not OS
isolation, and is not authority for model-run teardown or descendants. All behavior here has only fake-client evidence; real
tmux protocol, environment and isolation require the separately authorized
preflight. Hash checks are not immutable filesystem protection.

## Scenario and driver APIs

`completionScenario`, `questionScenario`, and `restrictedResumeScenario` in
`scenario-runner.ts` invoke registered host tools, correlate receipts and events,
and reconcile direct-root evidence. Restricted resume requires unchanged sidecar
allowlist and correlated `integration_active_tools` tool-call/result evidence in
both attempts. The operator must include the test-only `active-tools-fixture.ts`
in the frozen snapshot and hash it in the manifest; it is not a profile edit.
`frozenSurfaceScenario` loads the pinned mux only after static validation and
uses a supplied owner-attestation/inspection seam. It verifies generated output
and owned-window focus and sizes, sends `exit` to both owned shell roots, and
requires a separate `inspectProgram(surface)` observation with the exact surface,
`state: "exited"` and `exitCode: 0`. A screen sentinel is not exit evidence.
Running is polled only until the deadline; unknown, mismatched or nonzero evidence
fails without closing surfaces. Adapter attestation and isolation are not
implemented here.
The unit tests exercise these APIs with fake hosts and muxes, not real backends.

`driver.mjs <absolute-scenario-module> <absolute-report> <timeout-ms>` is an
isolated Node driver: it creates an exclusive report and records only `starting`,
`completed`, `failed`, or `deadline`, without shutdown or cleanup.
`runOwnedDriver` in `driver-controller.ts` adds a wall deadline outside that
driver. Before signalling its directly owned ChildProcess it persists deadline
evidence, then uses bounded TERM/KILL escalation on that reference only. It
retains the driver report and context and never signals descendants or restarts.
An observed driver exit or completed report is not proof of an agent outcome or
descendant exit. If persistence or exit observation is uncertain, stop and
reconcile; never relaunch automatically. Real suite wiring awaits the separate
adapter, and a separate real-parent smoke remains required.
