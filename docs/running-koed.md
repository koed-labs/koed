# Running Koed

See [Desktop updates](desktop-updates.md) for update notices and how to update.

## Linux x64 Desktop release candidate

Linux Desktop release packaging targets x86-64 with glibc 2.35 or newer. The
native runtime is built on Ubuntu 22.04; a full Linux Desktop release rehearsal,
including direct FUSE launch, has not yet been verified. Do not treat this as a
published or supported distribution until release qualification succeeds.

No Linux distribution has been qualified for this Desktop release yet. The
planned build baseline is Ubuntu 22.04 x64, not a claim of successful testing
on Ubuntu or other distributions. Linux ARM64, musl-based systems, and Desktop
auto-update are outside this release scope.

For a qualified release, download both assets from the official release into
the same directory. Check the checksum before running the AppImage; a checksum
alone does not authenticate the download or its publisher. A graphical session
and Electron's Linux system libraries are required. The release workflow
installs GTK 3, NSS, ALSA, GBM and XSS libraries for its Linux smoke environment;
package names and availability vary by distribution. Direct AppImage launch
also needs FUSE 2 and access to `/dev/fuse`:

```bash
sha256sum --check koed-desktop-linux-x64.sha256
chmod +x Koed-<version>-x86_64.AppImage
./Koed-<version>-x86_64.AppImage
```

Replace `<version>` with the actual release version. Stop if checksum
verification fails. Where FUSE is unavailable, AppImage extraction
(`--appimage-extract`) can be used to inspect or run the extracted
`squashfs-root/AppRun`; running it still requires a graphical session and
compatible libraries. This fallback does not establish that direct FUSE launch
works and must be verified on the target machine.

Each AppImage launch mounts the app at a new temporary path. Desktop
identifies its installation by the AppImage file, so keep it at the same
path. Moving or renaming the AppImage makes Desktop treat it as a different
installation, as moving an installed app would on macOS.

On first run, follow Desktop's guided setup and confirm provisioning when
prompted. The local runtime is installed under `KOED_HOME`; setup also provisions
the required embedding model. Model downloads require network access. See
[Native Runtime Assets](native-runtime-assets.md) for runtime details.

## Headless Remote Integration

An AI Client can use an existing backend without Electron or local database,
API, embedding, or privacy services. [Headless Remote MCP](headless-remote-mcp.md)
covers the opt-in backend transport, OAuth consent, dedicated `KOED_HOME`, and
`koed remote` commands. Keep its local background helper running for
automatic capture, Personal Memory Answer tasks, and LCM Summaries. The remote
backend retains its normal dependencies and never runs LLM synthesis.

## CLI help

`koed --help`, command help, and Personal Sync recovery help load without
initializing service-start modules. Commands load the existing implementation
when dispatched; help does not provision runtimes, models, or components.

## Command migration

The Server workspace package is now `@koed-labs/server`. Use `koed` instead of
`koed-server`, or `pnpm koed` instead of `pnpm koed-server` in a source checkout.
The old command is not retained as an alias. The package remains private; public
npm installation will be delivered separately. Existing Desktop and standalone
archives continue to include the complete service runtime. New standalone
archives expose `bin/koed`; installers still accept the legacy launcher in
previously released archives.

## Approval Activity remediation

After upgrading an existing database, an Operator can inventory legacy
approval-derived semantic data without mutation:

```bash
pnpm --filter @koed-labs/db approval-activity:inventory
```

The bounded report is stable across repeated runs and counts affected Memory
Events, embeddings and queued work, LCM derivatives, semantic replicas, and
snapshot or continuous shares. Ambiguous scopes stop correction and require
Operator review. After reviewing the inventory, apply the idempotent correction:

```bash
pnpm --filter @koed-labs/db approval-activity:correct
```

Correction removes semantic derivatives, schedules eligible rebuild/deletion
work, and revokes only deterministically affected snapshot shares. It preserves
the owner Approval Activity timeline and byte-exact Conversation Source
Artifacts, access grants, exports, and Fork Snapshots.

> [!IMPORTANT]  
> Codex, Claude Code, Pi, Antigravity, and Grok Build are AI Client integrations. Antigravity has one connection for the CLI and standalone App. See their client-specific guides for platform support, setup, and limitations.

Open [Grok Build](grok-build-integration.md) on Home or in Settings → AI models.
Koed connects the CLI on Linux and WSL. On Apple silicon Macs, it can connect
the CLI and Desktop editor together. One Grok Build menu controls Historical
Import and Disconnect. In WSL, [install both Koed and the CLI in the same distribution](grok-build-integration.md#linux-and-wsl).

Koed's server deployment unit is `koed-server` plus dependencies. Internally,
`koed-server` supervises API, Worker, and the local Transcript Watcher, and connects
to the configured Embedding Service. Postgres with pgvector stores Users, API
Tokens, Memory Events, Memory Nodes, embeddings, and Capture Policies. Redis
backs BullMQ queues when `WORK_QUEUE_BACKEND=bullmq`; the Postgres-backed local
queue is used when `WORK_QUEUE_BACKEND=local`.

The README Quickstart is the supported first-time path for basic local use: one
bundled-local setup that avoids Docker, external Postgres, and external Redis.
This document covers advanced running modes, development fallbacks, manual
control-plane commands, and smoke workflows.

In source checkouts, `koed-server` defaults to external dependency mode unless
`KOED_DEPENDENCY_MODE=bundled-local` is set. In external mode it connects to
Operator-managed Postgres, Redis/BullMQ, and Embedding Service endpoints; it
does not start or stop Docker Compose dependencies.
For server/private VPS terminology and migration notes, see
[server-deployment-boundary.md](server-deployment-boundary.md).

## Manual control-plane commands

When the public npm package is available, install its control plane without
installing service components:

```bash
npm install --global @koed-labs/server
koed --help
koed components status --json
```

Service components, native runtime dependencies, and models remain separate,
explicit installs. Component archives require canonical manifests matching hashes
compiled into the trusted version-matched control plane; offline setup supplies
archive and manifest paths to `koed components install`. Do not rely on `koed start`, help, or status to download or provision
runtime artifacts. Then install the native runtime and required models explicitly
with `koed runtime install --provider homebrew --dependency-mode bundled-local
--json` and `koed models install --kind embedding --json` as applicable. See
[Explicit component provisioning](#explicit-component-provisioning) for upgrade,
staging, activation, and downgrade rejection rules.

`pnpm desktop:start` opens Koed Desktop, which auto-starts `koed-server`, runs
mandatory core setup when needed, and keeps the startup screen visible until
core services are ready. AI Client setup is optional and explicit.

In a source checkout, the Desktop `prestart` script runs
`pnpm source-runtime:prepare` before Electron starts. This command calculates a
SHA-256 fingerprint for the API, Worker, MCP Server, Embedding Service, Privacy
Filter Service, and their workspace dependencies. It builds these packages only
when their inputs or required outputs changed. Before a rebuild, it removes
the service packages' compiled output and TypeScript build state so deleted
source modules cannot remain in an artifact. It retains the Server control
plane, which includes the CLI. Workspace builds run one at a time to limit
peak memory use. Desktop packaging uses the same preparation step before
staging its service runtime.

The catalog in `config/source-runtime-catalogs.json` lists approved Linux CPU
and CUDA downloads and, when present, Apple silicon GGUF and MLX downloads.
After the workspace build, preparation adds it to the generated
Server control plane. Repository review approves its release, asset identities,
and checksums. A checksum is a value calculated from file contents.

Native versions can be older than the product version. They must meet the
minimum runtime version, interface requirements, and CPU/CUDA compatibility
requirements. Preparation stops if the catalog is missing or incompatible.
A manifest lists the files in a runtime download. Installation still compares
manifest, archive, and extracted-file checksums. CUDA still requires driver
tests and tests that run the model.

Version Koed PRs update the catalog from published stable releases. The update
tool makes sure that downloaded files match their checksums before proposing a
change. Startup uses the committed catalog and never selects a newer release.
See [source runtime pin updates](release-versioning.md#source-runtime-pin-updates)
for the release rules and manual update command.

Koed builds application services from this checkout. The optional
`config/source-component-catalog.json` lists reviewed Base/Privacy downloads.
These downloads require an exact product-version match. A missing or older
catalog leaves these downloads unavailable but permits source Personal
setup. Native catalog updates leave component versions unchanged. Official
release builds still require a complete component catalog for their product
version.

The source preparation fingerprint includes these catalog inputs and records
hashes of the two generated catalog modules. A later workspace build that replaces
them with null placeholders makes the prepared runtime stale. Preparation repairs
it only after checking that no source supervisor is using those outputs. Explicit
release-build catalogs retain their own authority; development pins never replace
them. The catalog-less tracked source modules and frozen component runtime
boundary remain unchanged.

Source supervisors record the control-plane installation identity in their
supervisor lock, alongside the PID and process identity. This lets Desktop and
the CLI from the same checkout manage the running services without a packaged
generation pin. A different checkout cannot change processing or stop that
runtime. Packaged installations continue to require their generation ownership
records. After upgrading an already-running source supervisor that predates this
record, restart local services once; missing ownership stays unverified until
the new supervisor publishes its identity.

Source and packaged supervisors both have up to 60 seconds to finish their
bounded child-process shutdown before stop falls back to direct signals. This
lets the Embedding Service finish closing during CPU/GPU changes. Shutdown
rejects queued model loads, waits for any in-flight model startup to settle, and
stops its final child before returning. Requests cannot restart the model while
the HTTP server is closing. Desktop allows 90 seconds for the stop command to
return before reporting a timeout.

The Server build compiles into a temporary directory and checks every expected
output plus executable CLI help before replacing generated files. Compilation
errors and interruptions during compilation leave the previous CLI intact.
The build publishes new dependencies before replacing existing files. It
removes obsolete outputs after all replacement files are present. A failed
service build therefore retains CLI help for diagnosis and recovery.

The source-runtime state is under
`node_modules/.cache/koed/source-runtime-build.json`. A failed or interrupted
build leaves a dirty marker beside this file. The dirty marker prevents a later
start from using partial service outputs. Preparation also requires the CLI
entrypoint and its generated command tree. If workspace dependencies do not match
`pnpm-lock.yaml`, run `pnpm install` before preparation.

Use these commands for source-checkout diagnostics:

```bash
pnpm source-runtime:check
pnpm source-runtime:prepare
```

Both commands print the state, fingerprint, and duration for development logs.

The source `koed start` path only checks these outputs. It does not build
them. The supervisor records a repository lease while it uses the outputs.
Preparation fails instead of changing stale outputs that a live supervisor
uses. Stop that supervisor before you prepare the stale runtime. Packaged
Desktop and standalone `koed-server` packages do not use this fingerprint.

### Test source setup with a fresh home

On Apple silicon, first check that the reviewed catalog includes
`macos.mlx`. Publication alone does not update a checkout. Once the
[catalog refresh](release-versioning.md#source-runtime-pin-updates) lands,
run `KOED_HOME="$(mktemp -d "$HOME/koed-mac-test.XXXXXX")" pnpm desktop:start`.
On an eligible Mac running macOS 26 or later, check that Desktop recommends
MLX and offers CPU processing with GGUF. After setup, confirm the active
runtime in Settings → Services. An existing home keeps its selection.

On Linux/WSL, use Node.js 24, the lockfile's pnpm version, and a glibc 2.35+
x64 distro. Keep the checkout and test homes on the Linux filesystem. No
Homebrew installation, CUDA toolkit compilation, catalog override, or checksum
bypass is required. WSL uses the Windows NVIDIA driver exposed to Linux.

Install dependencies once, then launch a separate empty home for each test:

```bash
pnpm install
export KOED_HOME="$(mktemp -d "$HOME/koed-cpu-test.XXXXXX")"
pnpm desktop:start
```

Choose **CPU processing** and finish local setup. Confirm that Services reports
ready CPU processing and that a synthetic Memory can be captured and found.
Close Desktop and stop that test home's services before the next test:

```bash
pnpm koed stop --json
export KOED_HOME="$(mktemp -d "$HOME/koed-cuda-test.XXXXXX")"
pnpm desktop:start
```

On a supported NVIDIA device, select CUDA and explicitly approve its download.
Complete setup and check Settings → Services → Hardware Acceleration: the active
Embedding Service must report ready CUDA processing. Setup must pass model-backed
GPU offload and CPU/GPU embedding agreement; seeing the GPU name alone is
insufficient. Capture and find another synthetic Memory. Switch to CPU in the
same settings, confirm ready CPU processing, and find that Memory again to check
CPU recovery without changing the model or stored vectors. For setup-time
fallback, repeat with another empty home, cancel CUDA before activation, choose
**Continue with CPU**, and confirm setup completes on CPU. Stop each test home's
services before changing `KOED_HOME`; keep test homes until diagnostics are no
longer needed. Do not remove an existing home to make these tests fresh.

Release assembly uses one `@koed-labs/app-runtime-stage` production deployment as
source for base and optional privacy payloads. `scripts/component-assembly.mjs`
projects manifest dependency closures into independent component roots; shared
packages are copied into both trees when needed, and each tree carries its own
third-party notice inventory. Target pruning remains governed by the reviewed
privacy native-package policy, including ONNX Runtime, Sharp, and Argon2 target
files. Assembly removes verified Claude Agent SDK platform executables and
prunes node-pty to reviewed target before projecting either component; assembly
asserts those target boundaries afterward. Runtime closure does not use
package-count or size-based deletion. A TypeScript JavaScript AST audit checks
`.js`, `.cjs`, and `.mjs` files in declared package closures for import/export,
`import()`, `require()`, `require.resolve()`, `import.meta.resolve()`, `require.apply()` calls, and
`new URL(literal, import.meta.url)` references. Parser
errors, unresolved literal targets, ambiguous targets, and unowned dynamic
loader edges fail assembly. Package imports such as `#imports` must resolve to
Node's exact loader-selected target; failed resolution does not fall back to
manifest-string path joining or directory index inference. `module` and `types`
metadata alone do not exclude source files: files beneath those paths remain
audited, including targets selected by conditional exports. Non-runtime source
exclusions are maintained against explicit package/file ownership and record a
rationale in the inventory; generic directory-name and manifest-subtree
heuristics are not used. Inventory records each maintained runtime edge's
package/file/expression, rationale, and limits, plus excluded non-runtime source
files with reasons. Pino's caller-selected transport resolver is not a promise
to bundle arbitrary transports; any configured target must be separately
included and verified. Claude Agent SDK's exact module-relative resolver is
owned only for fixed platform CLI candidates guarded by existence checks; its
platform executables are removed and asserted absent. The native addon loader's
computed platform package is owned only when a declared `msgpackr-extract`
optional platform package is present in closure. An empty unowned-edge list
is not proof of arbitrary computed filesystem paths, native addon
internals, or loader behavior assembled through arbitrary control flow. Selected
host-target native modules are loader-smoke-tested separately. This build step does not
change source Desktop or standalone
runtime layout; their consumers remain on existing staging until component
resolution is integrated.

### Verified runtime lifecycle boundary

The verified component store now has lifecycle primitives for selecting one
whole generation, pinning it to a live runtime process, and cleaning only
verified inactive generations. Lifecycle mutations are serialized across
processes; activation is blocked while a runtime pin is live or its process
identity cannot be confirmed. Activation also requires the generation owner to
match the validated requester. Cleanup never removes User data or installed
models. A current pointer is replaced atomically only after candidate
verification succeeds. Generation downgrades remain blocked. Activation compares
product versions directly: its version guard does not validate database
compatibility or restore database state. Lifecycle and component-store lock directories
use atomic creation and never reclaim a lock automatically: observing owner data
or elapsed time cannot prove no concurrent process is between inspection and
replacement. A stale lock requires Operator recovery only after all Koed
processes using that `KOED_HOME` are stopped. Never delete a lock while any
Koed process may be live; after stopping all such processes, remove only the
relevant `$KOED_HOME/run/generation-lifecycle.lock` or
`$KOED_HOME/runtime/components.lock`, then retry. Never use an `O_EXCL` check
followed by rename to reclaim a lock.

The supervisor monitors essential child processes during startup as well as normal operation.
If a child exits or startup is stopped, it cancels readiness probes and polling delays immediately.
It stops managed children and its native Postgres before releasing the runtime pin and supervisor lock.
A dead API cannot become ready through further polling.
If cleanup cannot confirm that the children stopped, the supervisor retains those ownership protections and reports the failure.
Desktop recovery must still authenticate the previous generation before restoring it.

`resolveKoedAppRuntime` maps a supplied generation selection to component
paths; it is not an authentication boundary and does not verify or pin a
selection. Packaged service launch uses the asynchronous verified selection
flow: resolve effective configuration, calculate component requirements,
verify owner and control-plane version, pin the active catalog-verified generation, then
resolve paths from the verified generation before starting app services. The
supervisor holds that pin until stop or confirmed startup cleanup. API, Worker,
MCP Server, Capture Hook, Embedding Service, and optional Privacy Service paths
come only from selected component roots. Read-only diagnostics may resolve a
verified generation without pinning; they never spawn service entrypoints.
Missing or mismatched generations fail startup; startup never downloads a
replacement or falls back to checkout, package, sibling, or legacy runtime
paths. Source-checkout development retains source paths. Desktop-owned
activation remains fail-closed until Desktop uses its validated private
supervisor channel; environment flags cannot assert Desktop ownership.

Trusted version-matched control planes embed expected canonical-manifest SHA-256 hashes. Downloaded manifests or sidecars cannot supply that authority. Missing catalog pins fail closed; see [ADR 0057](adr/0057-versioned-component-manifest-pins.md). Staging a verified generation does not activate it.

### Explicit component provisioning

`koed components status --json` reports required, installed, staged, active,
incompatible, and missing component state without starting services. Help and
native/model status commands do not import the service runtime. `koed start`
never downloads or installs components, native runtimes, or models; provisioning
must be requested explicitly.

Install a component matching the invoked control plane's product version from an offline archive/manifest pair:

```bash
koed components install --component base \
  --archive /path/to/base.tar.gz \
  --manifest /path/to/base.manifest.json --json
```

or exact-version artifact URLs (example requires trusted control plane version `1.2.3`):

```bash
koed components install --component base \
  --version 1.2.3 \
  --archive-url https://artifacts.example/base.tar.gz \
  --manifest-url https://artifacts.example/base.manifest.json --json
```

Canonical manifest bytes must match the expected hash compiled into the trusted version-matched control plane. Archive/file hashes and actual-process target/runtime compatibility remain mandatory. CLI flags cannot replace pins, assert Desktop ownership, or select another installation owner; removed `--signature` and `--signature-url` options are rejected. Network inputs are explicit; status, help and start perform no downloads. Another product version is rejected rather than staged under current pins. An incomplete required component set, `--stage-only`, or a running service leaves verified components staged.

For an upgrade, stop services through their current owner, invoke the new version's trusted control plane, and install the complete matching-version Base/Privacy set required by configuration. Old-version components are never reused. Installation may activate a complete stopped generation automatically; use `--stage-only` to defer activation, then `koed components activate --version <version> --json`. Verify startup and health afterwards. Prior selection metadata establishes owner/version ordering only, not runnable authority or historical publisher authentication; malformed metadata fails closed. Status identifies an incompatible old selection without starting it. Activation requires the invoked control plane to match the selected version. A matching older control plane does not authorize a
generation downgrade or establish compatibility with newer database state.
Same-version recovery may switch between verified generations, such as Base-only
and Base with Privacy. `koed components cleanup --json` removes only verified inactive
generations and retains the two newest eligible generations. Cleanup never
removes User data or models.

Raw development builds may lack a compiled catalog. The documented source flow
runs `pnpm source-runtime:prepare` to embed the reviewed matching catalogs before
Desktop starts. A missing or mismatched source catalog fails preparation; update
the reviewed build input or use the matching trusted release. Do not bypass
verification or supply ad hoc CLI/environment trust inputs.

Task 7 focused evidence (Node `v24.13.1`):

```sh
/Users/jedd/.npm/_npx/8a4b1eccb173403d/node_modules/node/bin/node --version
# v24.13.1
/Users/jedd/.npm/_npx/8a4b1eccb173403d/node_modules/node/bin/node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js --filter @koed-labs/server exec vitest run src/start.test.ts src/service-runtime-selection.test.ts src/local-privacy-runtime.test.ts
```

Task 7 evidence (Node `v24.13.1`; `pnpm` resolves to
`/opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js`;
`/opt/homebrew/lib/node_modules/pnpm/bin/pnpm.cjs` is absent):

```sh
export PATH=/Users/jedd/.npm/_npx/8a4b1eccb173403d/node_modules/node/bin:$PATH
node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js --filter @koed-labs/server exec vitest run src/app-runtime.test.ts src/paths.test.ts src/local-privacy-runtime.test.ts src/start.test.ts src/stop.test.ts src/status.test.ts
# 6 files / 163 tests passed
node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js --filter @koed-labs/server exec vitest run src/service-runtime-selection.test.ts
# 1 file / 5 tests passed, including current-directory MCP artifact never-spawn regression
node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js --filter @koed-labs/server test
# 51 files / 723 tests passed
node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js --filter @koed-labs/server typecheck
node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js --filter @koed-labs/server build
node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js lint
node /opt/homebrew/Cellar/node@24/24.14.0/lib/node_modules/corepack/dist/pnpm.js exec prettier --check packages/koed-server/src/generation-lifecycle.ts packages/koed-server/src/local-privacy-runtime.test.ts packages/koed-server/src/local-privacy-runtime.ts packages/koed-server/src/service-runtime-selection.test.ts packages/koed-server/src/service-runtime-selection.ts packages/koed-server/src/setup.ts packages/koed-server/src/start.ts packages/koed-server/src/start.test.ts packages/koed-server/src/status.ts docs/running-koed.md
```

Typecheck, build, lint, and targeted formatting passed. Full
At that verification, `pnpm fmt:prettier:check` was blocked by eight pre-existing untracked
`.superpowers/sdd/2026-10-05-publish-koed-labs-server/` planning files; they were
not reformatted as unrelated material.

On a normal foreground launch, Desktop creates and loads its main window before
it resumes the managed local `koed-server`. Platform secret-provider
initialization runs after the window exists and before the runtime resumes. A
blocked or interactive operating-system credential provider therefore cannot
leave the User with no application window.
Managed Conversation draft storage selects its existing encryption provider
only when a draft is read or changed. A provider failure rejects that operation
without switching to a weaker store.

During external-service setup, Desktop starts its managed local API before
it checks model readiness. That API validates the configured external services.
Desktop does not install or start those Operator-managed dependencies. Failed
startup or model readiness prevents setup from completing.

A packaged User can enable **Launch Koed at startup** in General settings. A
login launch takes the background path: Desktop creates its macOS menu-bar or
Linux/Windows system-tray indicator and resumes the managed runtime without
creating the main window. A manual launch, deep link, or indicator action later
creates or focuses the window. Closing that window leaves Koed running; use the
indicator's **Quit Koed** action to stop Desktop and its managed runtime. macOS
uses the native login-item service, Linux uses a Koed-owned XDG autostart entry,
and Windows-compatible application code uses an exact executable registration
with `--background`. Native Windows packaging, signing, runtime distribution,
and packaged smoke testing are not shipped in this build.

A fresh or incomplete foreground setup opens the guided setup without silently
installing runtime or model assets. After explicit User confirmation, Desktop
checks and runs the package, native runtime, embedding model, local services,
client-neutral core artifacts, and final verification stages in order. It may
report detected AI Clients, but detection is diagnostic only: mandatory setup
never selects, edits, or configures Codex, Claude Code, or Pi. Existing client
profiles remain untouched. Completed stages are skipped. Only the active stage
is shown as running, model download progress comes from transferred artifact
bytes, and a failure stops the workflow with a retry that re-inspects local
state. The automatic resume wait is bounded so broken local runtime state
remains diagnosable from the app.

The normal Desktop surface is a product UI rather than an operations dashboard.
It keeps successful setup details collapsed, surfaces remediation only when
needed, and leaves Personal available during Team outages. Team enrollment,
reconnect, backend change, and failure-recovery behavior is documented in
[Koed Desktop](desktop-ui.md). Advanced Diagnostics remains available for
Operator troubleshooting without exposing reusable credentials to the
renderer.

`koed-server` owns `KOED_HOME`, runs API and Worker as supervised
local app processes, and records runtime state under `KOED_HOME/run`. In
external dependency mode, Docker Compose or another dependency launcher is
Operator-managed infrastructure.

Check service state or stop/restart supervised local processes from any headless
shell:

```bash
node packages/koed-server/dist/cli.js status --json
node packages/koed-server/dist/cli.js status --startup --json
node packages/koed-server/dist/cli.js doctor --json
node packages/koed-server/dist/cli.js setup core --json
node packages/koed-server/dist/cli.js identity status --json
node packages/koed-server/dist/cli.js identity rotate --json
node packages/koed-server/dist/cli.js start --daemon --json
node packages/koed-server/dist/cli.js stop --json
node packages/koed-server/dist/cli.js restart --json
```

Desktop's unready health indicator refreshes full diagnostics every five seconds,
then stops periodic refreshes once healthy. Status events still refresh immediately.
Full diagnostics validate API access and AI Client configuration, so their polling
must leave room in the shared control quota for startup, setup and background work.
The API's rate-limit protections are unchanged.

`status --startup --json` is the bounded machine-readable readiness contract
used by the supervisor and Desktop while local services start. It reads managed
runtime ownership and process IDs, parses the API `/ready` checks, probes live
Privacy Filter health when Team collaboration is enabled, and validates the
local credential. It does not inspect AI Client profiles, MCP or Capture Hook
configuration, device identity, upstream backends, last verification, or model
digests. Use normal `status --json` or `doctor --json` for those diagnostics.

Privacy Filter health requests have a five-second deadline. Startup polling
does not request accelerator diagnostics, so those diagnostics cannot delay
the next readiness check.

Privacy Filter model installation retries interrupted network transfers and
transient HTTP 408/429/5xx responses up to three attempts per file. Partial files
are removed on failure; only complete files with the pinned SHA-256 and size
are published. Checksum mismatches and permanent HTTP errors fail closed rather
than being retried as successful downloads.

Privacy Filter startup emits `privacy.startup` stage timings for CPU model load,
CPU parity validation, provider selection and HTTP listening. These logs contain
no classified text or credentials. A timeout still fails readiness; use the last
completed stage to distinguish slow loading from an unavailable service.

The separate Linux x64 Team CPU image packages the newer ONNX worker, bounded
two-worker scheduling and short-field batching. Its qualified service profile,
resource bounds, deployment/rollback procedures, and platform limits are documented in
[Packaged Privacy CPU worker](privacy-cpu-worker.md). Native/provider defaults
remain unchanged.

Bundled-local Team startup verifies every pinned Privacy Filter model file once
before the Privacy Filter process is spawned. Readiness polling then trusts the
running service health response and does not read the model again. A later
normal status or explicit model-status command remains a deep diagnostic and
calculates the digest again. If Team collaboration is enabled after a
supervisor starts without Privacy Filter, status reports that a restart is
required. Restart with the same Team collaboration setting as Desktop. The
missing process is not reported as an indefinitely loading service.

The supervisor log records structured `koed.supervisor.startup` events. Events
from one process share a `startupId` and contain a `milestone` plus cumulative,
monotonic `elapsedMs`. Successful startup records dependency and process-spawn
milestones through `final_supervisor_status_emitted`; startup failure records
`startup_failed`. These events contain no credentials or environment values.

Standalone CLI `start --daemon --json` starts a detached `koed start` supervisor and returns machine-readable startup intent for scripts. Packaged Desktop instead has Electron main spawn its private long-running supervisor child with inherited IPC and a fresh nonce handshake; the child verifies its Desktop runtime bundle and privately admits, activates, and pins the bundled base generation under the same lifecycle lock used by catalog-pinned generations. This lets packaged Personal startup work with a fresh `KOED_HOME`; public generation reads still accept only fully verified catalog-pinned store generations, and the bundle capability—not an environment path or persisted public record—authorizes execution. The child signals ready only after supervisor health checks complete, then receives manager-owned stop/restart signals. One live supervisor owns each `KOED_HOME`: startup acquires an atomic lock before allocating automatic ports or starting dependencies, and a concurrent start reuses the live supervisor instead of rewriting `config/local-ports.json`. Stale locks are reclaimed after their owning process exits. Bundled-local cleanup stops native Postgres only when the current startup actually started it, so a failed concurrent or recovery attempt cannot stop another live supervisor's database.

Startup and `status --json` also inspect clone-safe local identity without blocking local services. JSON includes redacted `deviceIdentity` with opaque deployment/device IDs, health, remote-operation gate, and platform-protection level; it never contains raw host proof, proof references, paths, fingerprints, API Tokens, or upstream credentials. First boot records durable bootstrap state under `KOED_HOME/config` before proof/state writes, so faults never silently regenerate identity from disposable `run` state. Missing, malformed, mismatched, or unsafe proof/state leaves local capture and Recall available but blocks upstream enrollment, Cross-Identity Sync, Team local-edge proxying, and other remote work. Copying identity to another same-host `KOED_HOME` path fails proof binding. Native Windows reports limited protection and remote work fails closed. A perfect full-machine clone or restored image at same canonical path remains locally indistinguishable; remote collision detection and explicit re-enrollment are required.

Use `identity rotate --json` only for explicit repair/replacement: it preserves deployment ID, creates a new device ID/proof, preserves local Memory, disables local routes, and invalidates local enrollment references where possible. Koed does not self-revoke remote credentials without authorized upstream flow. If remote revocation remains pending, rotation stays `repair_required` with redacted `pendingRemoteRevocation` state and never reports healthy; revoke remotely, run `identity rotate` again as Operator acknowledgement, then re-enroll.

`stop` is idempotent. Missing/stale process IDs are reported in JSON but do not fail the command. After managed services stop, the CLI verifies the runtime PID against the supervisor lock and writes an identity-bound stop request containing the PID and supervisor start time. The matching supervisor consumes that request and exits itself; the stop path never sends signals to a supervisor based only on a recorded PID. Runtime state is removed only when its identity is unchanged, and a terminating supervisor removes the shared lock only while it still owns that lock. Standalone CLI `restart --json` runs the same stop lifecycle, starts a detached `koed start` supervisor, and returns machine-readable JSON without streaming startup logs. Packaged Desktop restarts its manager-owned inherited-IPC child instead. Stop order is Transcript Watcher, Worker, API, then native Embedding Service and native Postgres via `pg_ctl stop -D <dataDir> -m fast` in bundled-local mode. It does not stop Docker Compose. External dependency mode does not stop Operator-managed Postgres, Redis, or Embedding Service.

On macOS, Desktop and its command-line launcher check the supervisor's start
time with the system `ps`, using a fixed locale and the system time zone.
Terminal `PATH`, locale, and `TZ` overrides do not change the owner identity.

API, Worker, and the bundled-local native Embedding Service are
essential managed children. After startup, an unexpected exit or process error
from any one of them makes the supervisor stop the remaining managed children,
stop owned bundled-local dependencies, remove its runtime ownership state, and
exit nonzero. The supervisor does not restart individual children in-process;
the deployment supervisor restarts the complete service set. SIGINT, SIGTERM,
and an identity-bound `koed stop` request use the same idempotent cleanup
path and exit cleanly.

The Worker reports readiness over a private channel after it validates its
configuration and starts its queues. The supervisor waits for that signal
before publishing the Worker PID as healthy. If the Worker exits during
startup, Desktop reports a failed restart.

The Local AI Runtime can exit with code `143` after a supervisor-requested
shutdown. An exit with that code while services are running is still a failure.

In a source checkout, the supervisor verifies and leases the prepared runtime.
It then launches the built API and Worker Node entry points directly. Recorded
process IDs identify the service processes. Stop and restart therefore do not
leave package-manager child processes listening on Koed ports.

Local upstream enrollment orchestration is exposed as machine-readable
control-plane state for Desktop and headless scripts:

For native Team Memory Answer execution, add `--memory-answers` to enrollment
start and approve the additional execution permission in the browser. The
backend must advertise version 2 of `memory.answerTasks` with Team support.
Existing read-only enrollment is not automatically upgraded: cancel a pending
read-only request and start a new request with this flag. Execution routing is
enabled only after credential activation succeeds; denial, expiry, cancellation,
or disconnection leaves it disabled. This does not grant Personal Memory reads.

```bash
SOURCE_OWNER_PRINCIPAL_ID="<local-owner-user-uuid>"
node packages/koed-server/dist/cli.js upstream enroll start --id team-vps --source-owner-principal-id "$SOURCE_OWNER_PRINCIPAL_ID" --json
node packages/koed-server/dist/cli.js upstream enroll status --id team-vps --json
node packages/koed-server/dist/cli.js upstream activate --id team-vps --json
node packages/koed-server/dist/cli.js upstream enroll cancel --id team-vps --json
node packages/koed-server/dist/cli.js upstream disconnect --id team-vps --json
```

Desktop collaboration is carried by a separate authenticated local broker
started and supervised with the local `koed-server`. Electron main launches the
broker command internally and bridges its typed protocol to the allowlisted
preload API; it is not an Operator-facing network service. The broker owns the
active upstream connection, capability refresh, subscriptions, durable cursors,
replay, reconnect, and protected Team-state clearing. Desktop remains usable
for Personal notes, Personal channels, and Personal Memory when no Team backend
is enrolled or the remote backend is unavailable.

API and Worker must receive the same `KOED_TEAM_COLLABORATION_ENABLED` value.
Changing it requires restarting both processes. Disabling it removes Team
capabilities and Team routes/jobs while retaining Personal collaboration and
Personal Memory. See [Configuration](configuration.md) for the exact disabled
surface and required collaboration secrets. Desktop-managed local edges and
standalone server deployments both default the shared value to `false`. An
Operator must explicitly set
`KOED_TEAM_COLLABORATION_ENABLED=true` and restart API and Worker before using
Team collaboration.

`upstream enroll start` requires a registered upstream backend with fresh
validated capabilities and at least one explicitly enabled route-policy family.
For headless enrollment, `--source-owner-principal-id` binds Share Grant source
admission to the exact local Personal owner represented by the approved
credential. This is the local Koed owner identifier, not the remote login User
identifier. Desktop supplies it from its authenticated local owner context.
Browser approval atomically binds that source deployment and principal to the
remote User through the credential lineage. It does not start Cross-Identity
Sync or share any content.
It records non-secret local state under `KOED_HOME/run` and reports the next
browser action. It does not create API Tokens or write reusable device secrets
to ordinary config. Instead it creates a short-lived upstream browser approval
challenge, stores the pending local device secret in the encrypted
`KOED_HOME/secrets` credential store, and records only a `keychain://...`
reference in config. `upstream enroll status` validates the approved credential
against the upstream backend before marking the local backend credential
configured. Koed Desktop performs this reconciliation automatically while an
enrollment is pending and shows the activation URL as a manual fallback when
Linux/WSL host-browser integration is delayed or unavailable. `upstream
activate` explicitly selects the enrolled backend used for remote routing in
headless operation; enrollment alone does not replace an existing active
backend. `upstream disconnect` disables local upstream route families and marks the local enrollment
state revoked. These local mutations use a per-backend inter-process lock, with
remote requests kept outside the locked mutation phase. Browser approval and
upstream-side device credential revocation remain browser/session-mediated
local-edge flows.

## Standalone Server installer

Each release publishes `install-koed-server.sh`, a Bash installer rendered for
that exact release. It installs Koed Server for one User without Homebrew,
`sudo`, Docker or changes to the system Node. macOS 14+ on arm64 and Linux x64
with glibc 2.35+ are **candidate** targets: clean-host qualification of a
published release is still outstanding, and other hosts are rejected before any
change is made. The installer needs Bash and Python 3, plus `curl` when it has to
download a private Node.

Install the latest release:

```bash
curl -fsSL https://github.com/koed-labs/koed/releases/latest/download/install-koed-server.sh | bash
```

Each installer installs exactly the release it was published with. `latest`
resolves to the newest published release, so this command installs whatever is
current when it runs. The script only defines functions until its final line,
so a truncated download does not start an installation. Piping still trusts the
bytes that were downloaded; HTTPS does not authenticate the script.

To choose a version or read the script first, download it from that release,
inspect it, then run it. `--version` is optional and, when given, must match
the installer's own release:

```bash
curl --fail --location --proto '=https' -o install-koed-server.sh \
  https://github.com/koed-labs/koed/releases/download/vX.Y.Z/install-koed-server.sh
less install-koed-server.sh
bash install-koed-server.sh --version X.Y.Z
```

What it does, in order:

1. Refuses an existing `KOED_HOME` it does not own (including Desktop
   installations and other versions) and an existing `~/.local/bin/koed` it did
   not create. Existing data is never modified.
2. Reuses the `node` on `PATH` when it is Node 24–26 with its own adjacent npm.
   Otherwise it downloads official Node 26.13.0 into
   `KOED_HOME/installer/node`, verifies the archive against SHA-256 values
   pinned in the installer, and extracts it with bounded, link-restricted
   extraction. The pins were taken from the Node release checksum manifest;
   that is not an independent attestation.
   On Linux x64, private Node also includes a checksum-pinned `libatomic.so.1`
   under its own `lib/koed` directory, together with the upstream copyright,
   GCC Runtime Library Exception, and GPL text. Its launcher sets
   `LD_LIBRARY_PATH` to that private directory for Node and its child processes,
   including after the installer exits. No system `libatomic1` package or
   `sudo` is required. An existing compatible Node installation is reused
   without modification. See [bootstrap download provenance](publishing-koed-server.md#private-node-bootstrap-downloads).
3. Installs exactly `@koed-labs/server@X.Y.Z` from the public npm registry into
   `KOED_HOME/installer/package` with lifecycle scripts disabled and inherited
   npm configuration ignored.
4. Writes the launcher `KOED_HOME/installer/bin/koed` and links it at
   `~/.local/bin/koed`. Shell profiles and `PATH` are not changed; the
   installer says when `~/.local/bin` is not on `PATH`. The launcher always
   manages the installed `KOED_HOME` and refuses a conflicting `KOED_HOME`
   environment value.
5. Installs the matching Base component from the release, the native runtime
   with `runtime install --provider release --dependency-mode bundled-local`,
   and the embedding model. Components and runtime assets are authenticated by
   the pins compiled into the package, not by the installer.
6. Starts the server with `start --daemon`, then waits until the supervisor it
   started holds this home's lock and `status --startup` reports healthy before
   running `setup core` and `doctor`.

It does not configure an AI Client; connect one afterwards. Koed CLI commands
run with a minimal environment, so inherited `KOED_*` overrides and
`NODE_OPTIONS` do not affect installation. Command output that may contain
credentials is never printed.

The installer holds `KOED_HOME/installer/lock` while it runs and records
progress in `KOED_HOME/installer/owner.json`. On failure it reports the phase
and leaves everything in place: nothing is stopped, rolled back or deleted.
Rerunning the same version resumes, skipping finished stages, and is safe when
the server is already running. If a run was killed, the lock directory remains
and must be removed by hand once no installer is running. The launcher records
the absolute path of the Node it was installed with; if a reused Node is later
moved or removed, rerun the same installer version to select a working Node.
Upgrades to another version are manual; the installer refuses them.

## Reset local state / start fresh

To start fresh with a new `KOED_HOME` and reset all local enrollment, memory, and
runtime state, follow this sequence:

1. **Stop Koed services:**

   ```bash
   koed stop
   ```

2. **Remove local runtime state:**

   ```bash
   rm -rf ~/.koed
   ```

3. **Desktop only:** Remove Electron-managed state (necessary if using Koed Desktop):

   ```bash
   # macOS
   rm -rf ~/Library/Application\ Support/Koed

   # Linux
   rm -rf ~/.config/Koed ~/.local/share/Koed

   # Windows
   # %APPDATA%/Koed
   ```

4. **Source checkout only:** Reset environment:
   ```bash
   # Unset all injected values to re-run env:setup
   unset API_DATA_ENCRYPTION_KEY API_TOKEN_PEPPER EMBEDDING_SERVICE_TOKEN \
     PRIVACY_SERVICE_TOKEN POSTGRES_PASSWORD DATABASE_URL REDIS_URL \
     EMBEDDING_SERVICE_URL
   rm .env
   pnpm env:setup
   ```

The fail-closed legacy-Authority behavior (documented in
[Configuration](configuration.md#personal-device-sync-v1-authority-configuration))
ends with exactly these reset steps: stop the service, remove `~/.koed`, remove
Desktop state (if applicable), and start fresh with a new `KOED_HOME`. This is
also the recovery path for device-identity issues or corrupted local state.

First boot takes a few minutes: the Embedding Service and Privacy Filter model
files download (~640 MB total), Postgres initializes, and the supervisor starts
managed services. Watch progress with `koed status --json` or tail
`~/.koed/logs/supervisor.log` to see startup milestones.

## Personal Device Sync local data plane

PDS local source publication is opt-in. Browser-authenticated PDS close/status/
retry/pause routes require Authority, envelope encryption, configured secret
reference runtime, relay, and current worker heartbeat. Standalone and Desktop
runtime use the same application-managed store under `KOED_HOME/secrets`; no
OS keychain, Electron session, D-Bus service, or interactive SSH credential
session is required. No raw environment/config or API Token can supply
group/private keys. Unsafe store state, missing provider command, expired
authority context, or package incompatibility disables PDS transfer only;
capture and Recall continue locally.

Close locks Session, exact ordered items, policy/pause state, and origin sequence
in one transaction. Crypto/envelope failure rolls all rows and sequence allocation
back. Publication pause is durable and rechecked before relay network action;
resume is explicit. Worker leases use fencing, bounded exponential retry, and
quarantine permanent crypto/policy failures. Do not edit or append a closed
source Session; start a new Captured Session. Replica source is read-only. Check local status through
`GET /v1/personal-device-sync/groups/:groupId/local-status`; status is redacted
and exposes only state counts/readiness, never package content, fingerprints,
paths, or key references.

### Connect a new headless or Electron device

Run `koed pair` on the joining machine (or `pnpm koed pair` in a
built source checkout). Paste its request link into **Devices → Add device** on
the existing Authority-hosting Electron installation, review, and confirm.
A joining Electron installation generates the same link from **Connect to an
existing device**. No recovery-file or recovery-code step is required for group
creation. See [Connect Personal devices](device-pairing.md) for the current flow.

Fresh server installations default to native `local-personal` / `bundled-local`
operation. The supervisor allocates ports and provisions its local credentials;
flags previously needed for headless pairing are unnecessary. Explicit external
runtime/dependency settings remain authoritative. Existing native runtime and
model prerequisites still apply; unavailable resources produce setup guidance.

### Personal Sync control commands

`koed personal-sync` is a bounded control-plane client; Authority owns
group, policy, membership, current head, activation, relay, and worker outcome.
Commands never report local enable/revoke success. The ordinary control commands
use `PDS_CONTROL_URL` plus `PDS_BROWSER_SESSION_FD` (FD number, not session
value); API Tokens and legacy credentials are rejected.

For legacy invitation links on an SSH-only joining device, `personal-sync join redeem` accepts the complete
one-time Desktop invitation link. Possession of this short-lived link authorizes
Personal Device enrollment; there is no comparison code or second Authority
approval. The command submits the signed request over the encrypted invitation
transport, waits for automatic enrollment, and completes local reconciliation.
Use only `--link-stdin` or `--link-fd`; `--link` is not supported. These
inputs keep the token-bearing link out of shell history or process lists. Treat
the link as a secret: do not log, persist, or share it beyond the intended
joining device.

It uses the Koed local Desktop credential only for the loopback reconciliation
step; headless `setup core` provisions that scoped credential in the same
application-managed encrypted store, so no Desktop window or OS keychain is
required on the joining device. Redeem resolves the local API from Koed's
configured port; set `PDS_LOCAL_CONTROL_URL` only when that API uses a
non-default local URL, and keep it an exact HTTP(S) loopback origin with no
credentials, path, query, or fragment. `PDS_CONTROL_URL` is reserved for the
encrypted pairing control endpoint and is never used for local reconciliation.
The local routes require the scoped `Koed-Desktop` credential and loopback
source; Personal API Tokens, `Koed-Device`, and non-loopback requests fail
closed. The joining User needs filesystem access to its local `KOED_HOME`; no
OS credential store or interactive session is required.

```bash
node packages/koed-server/dist/cli.js personal-sync status --json
node packages/koed-server/dist/cli.js personal-sync join request \
  --group-id "pds_group_id" --json
node packages/koed-server/dist/cli.js personal-sync join redeem \
  --link-stdin --device-label studio --json

# Supply link through an inherited descriptor when a supervisor owns stdin.
node packages/koed-server/dist/cli.js personal-sync join redeem \
  --link-fd 3 --device-label studio --json
node packages/koed-server/dist/cli.js personal-sync policy pause \
  --group-id "pds_group_id" --json
node packages/koed-server/dist/cli.js personal-sync policy resume \
  --group-id "pds_group_id" --json
node packages/koed-server/dist/cli.js personal-sync replica status \
  --group-id "pds_group_id" --json
node packages/koed-server/dist/cli.js personal-sync recovery-kit verify \
  --recovery-kit "$HOME/koed-recovery-kit.json" --password-fd 3 --json
```

Pairing stores only redacted backend request IDs locally. The internal
`challenge_id` binds the invitation to its enrollment request; it is not a
human-facing code and is never displayed as one. The invitation token is not
retained indefinitely: claimed recovery and completed final replay keep it only
inside encrypted bounded state. Active-device, recovery, revoke, and
conflict actions require exact pre-built signed transition data through
protected FDs; Authority validates CAS/current head, countersigns, and exposes
durable pending activation status. Arbitrary device IDs cannot succeed.

Desktop pairing recovery uses the encrypted application-managed PDS store under
`KOED_HOME/secrets`. Only claimed requests become durable: their canonical
signed request, device label, approval state, used-message IDs, and ten-minute
recovery deadline are retained. Pairing listener startup restores valid claimed
records before binding, and Desktop resumes automatic enrollment for them.
After completion, final completion can be replayed during a second bounded
ten-minute window, within a 64-exchange invitation limit; the client retries
ambiguous transport up to three times with fresh encrypted message IDs. Reused
message IDs are rejected.
Expired recovery deletes the retained snapshot and bearer token.

`--password` is rejected. Pipe password bytes through stdin or supply a file
descriptor; never put recovery passwords in arguments, environment, logs, or
config. Recovery-kit descriptor is strict scrypt/AES-256-GCM with canonical
metadata AAD, fixed salt/nonce/tag lengths, 0600 atomic fsync write, and
symlink refusal. PDS runtime and Authority material use the application-managed
`KOED_HOME/secrets/pds-secrets.json` store with a separate local key file,
owner-only permissions, bounded references, atomic writes, and inter-process
locking. Existing Electron OS-store state is not migrated; changing
`KOED_HOME` requires re-enrollment. Association and Remote Account Links alone
synchronize nothing.

### Legacy invitation-first Desktop pairing

After first-device Personal Device Group setup, open **Devices** on the
Authority-hosting installation and choose **Pair another device**. Koed shows a
one-time QR code, copyable private-network or Tailscale link, and expiry. The
link is the enrollment capability: the second Desktop may scan the QR, open the
`koed-pair://` handoff, or paste the link under **Join with link**, then choose
**Connect device**. Koed validates the signed request and completes enrollment
automatically; no short-code comparison or **Approve device** action exists.
The link is cleared after redemption and must never be logged or persisted.
Paste or QR scan is preferred. Opening `koed-pair://` uses OS protocol
activation: macOS normally sends the URL through Electron's `open-url` event,
while Windows/Linux may place it in argv on initial launch or single-instance
activation. That platform behavior means Koed makes no blanket no-argv claim;
users avoiding argv exposure should paste or scan. Joined devices are symmetric
Personal Memory replicas. They receive encrypted
packages directly when every recipient has a current reachable peer route, but
V1 does not copy the Authority key or offer another invitation from those
replicas. Unreachable devices continue through the configured relay.

Pairing requires both devices to reach the inviting installation's private
HTTP endpoint on TCP port `3310`. The listener binds one concrete non-loopback
private IPv4 interface selected from available interfaces; it never binds
`0.0.0.0` or a public address. This may be an RFC1918 LAN address or a
Tailscale address in `100.64.0.0/10`; Tailscale must be configured so the
inviting device's port is reachable over the tailnet. Invitation control and
relay URLs use exact bound host and port. The HTTP pairing server remains
private and must not be exposed to the public internet. The invitation lasts
ten minutes, is invalidated after completion except for bounded final replay,
and its bearer token is sensitive even though the application encrypts the
enrollment ceremony. Koed then uses the existing signed PDS membership and
encrypted relay protocol.

After enrollment, every Desktop keeps its private-network package receive path
available for certificate-authenticated encrypted replication and restores it
when local services resume. Invitation routes remain Authority-host-only and
are invalidated after use. Protected invitation, recovery-code, and IPC payloads
use owner-only `0600` temporary files that are fsynced, reopened read-only, and
unlinked before their descriptor is handed to a child; the open descriptor is
closed after use. Startup removes only stale files from the older linked-file
implementation when its owner PID is gone. If a receive path cannot bind,
Devices status reports the fault and transfer falls back to the relay; Personal
capture and Recall continue locally.

For API-first validation, run `pnpm pds-fixture:validate` with `DATABASE_URL`
set so its PostgreSQL stages execute. Against an isolated local-personal API
whose test User has no existing Personal Device Group, run:

```bash
PDS_E2E_CONTROL_URL=http://127.0.0.1:<api-port> \
PDS_E2E_BROWSER_COOKIE='<session-cookie>' \
pnpm pds-pairing:e2e
```

For the required two-database enrollment/recovery gate, run two isolated
`local_personal` APIs and additionally provide the joining API and its own local
authentication:

```bash
PDS_E2E_CONTROL_URL=http://127.0.0.1:<device-a-api-port> \
PDS_E2E_BROWSER_COOKIE='<device-a-session-cookie>' \
PDS_E2E_JOINING_CONTROL_URL=http://127.0.0.1:<device-b-api-port> \
PDS_E2E_JOINING_BROWSER_COOKIE='<device-b-session-cookie>' \
pnpm pds-pairing:e2e
```

The command rejects identical API origins. It verifies that the signed joining
state is independently reconciled and retained by Device B before its protected
runtime is rebound to Device B's local User.

An explicitly disposable API with public test registration may use
`PDS_E2E_ALLOW_REGISTER=1` instead of a supplied cookie. Never enable that
switch against a real User deployment. The command proves real Authority API
genesis, encrypted LAN exchange, signed active-device approval, epoch-2
activation on two isolated device identities, source refresh, relay binding,
optional second-database local reconciliation, and one-time invitation
invalidation. It emits no credentials. Desktop validation then proves the
QR/link handoff, source-package data plane, and rendered states.

Run `pnpm pds-fixture:validate` for deterministic shared-protocol crypto
vectors plus control/recovery lifecycle tests. Fixture matrix explicitly labels
DB-required Authority/relay/materialization and Projection/Recall cases rather
than claiming in-process coverage for those seams.

### Joined Personal validation

Against a clean, healthy bundled-local Personal stack, run the joined capture,
Projection, embedding, LCM expansion, and Memory Answer detail-mode smoke:

```bash
MEMORY_API_URL=http://127.0.0.1:<api-port> \
MEMORY_API_TOKEN='<personal-api-token>' \
DATABASE_URL='postgres://...' \
pnpm smoke:personal-joined
```

This executes the live LCM smoke first, including a real rollup expansion back
to source Memory Events, then calls the MCP `memory_answer` tool with
`answer_only`, `with_citations`, and `with_evidence`. Authentication for the selected local AI Client (Codex by documented default,
or another explicitly assigned provider), the bundled embedding model, and the
native PostgreSQL client remain live prerequisites.

For synchronized Personal source, verify the Personal Sync status before and
after the run. `semanticWork.authorityTier` identifies whether hosted Personal
or the Personal Device Group owns new embeddings; claim and artifact counters
prove accepted work without exposing source identities. Under hosted authority,
the local embedding queue must remain pending until an encrypted compatible
artifact is imported. Disabling or retargeting that explicit policy is the only
way local embedding authority resumes.

For two-device data-plane validation, first pair two distinct, running
bundled-local Personal installations and confirm both PDS workers are ready.
Then run:

```bash
PDS_SMOKE_DEVICE_A_URL=http://127.0.0.1:<device-a-api-port> \
PDS_SMOKE_DEVICE_B_URL=http://127.0.0.1:<device-b-api-port> \
PDS_SMOKE_DEVICE_A_API_TOKEN='<device-a-personal-token>' \
PDS_SMOKE_DEVICE_B_API_TOKEN='<device-b-personal-token>' \
PDS_SMOKE_DEVICE_A_BROWSER_COOKIE='<device-a-session-cookie>' \
PDS_SMOKE_DEVICE_B_DATABASE_URL='postgres://...' \
PDS_SMOKE_GROUP_ID='<personal-device-group-id>' \
pnpm smoke:pds-replication
```

The command enables future-closed-session publication, captures and projects a
unique transcript-backed Personal source on Device A, closes it, and requires
Device B to materialize and semantically retrieve the marker. It subscribes to
Device B's durable `koed_pds_local_sync` PostgreSQL notification channel before
close and performs a post-listen durable check, so it does not poll. The
receiving database URL is used only for readiness notifications; retrieval is
verified through Device B's authenticated Memory API.

## Project metadata discovery

Headless and Desktop flows can discover local Project metadata before linking a
Project to a Team Workspace:

```bash
node packages/koed-server/dist/cli.js project discover --cwd "$PWD" --json
node packages/koed-server/dist/cli.js project show --cwd "$PWD" --json
node packages/koed-server/dist/cli.js project list --json
```

Native Project metadata supplies checkout display and local execution context.
Named Personal Projects and their membership live in the database.
Discovery stores local checkout metadata under `KOED_HOME/config/projects.json` and strips credentials from Git remotes.
The exact Folder registry separately retains the originating device, profile, deployment, and directory lifetime.
Neither local metadata nor an equal path authorizes access to Memory or a Team Workspace.
Explicit Workspace association remains authoritative.

Desktop inventory reads do not run discovery or create named Projects.
After capture or verified source receipt becomes durable, the existing worker reconciles eligible sources in bounded pages.
It creates one default Project per canonical Git source or proven standalone exact Folder.
Rename, source removal, and deletion remain durable through refresh and restart.
The read-only reconciliation status distinguishes pending organization from an empty inventory.
See [Personal inventory](personal-inventory.md) for source eligibility and retained suppression.

Discovery and inspection use the shared `koed-server` Git Project probe. The
caller supplies its local profile configuration and persisted device salt;
the probe never creates capture-producer identities. Each Git command has a
five-second timeout and a one-MiB output limit. Successful observations are
cached for two seconds per profile, checkout, salt, and configuration revision.
Git marker, configuration, HEAD, and branch-ref changes invalidate the cache.
Probe results distinguish a non-Git directory from failed execution and
ambiguous output. Partial observations preserve the existing discovery metadata;
failed or ambiguous probes are not cached. Raw Git errors and remote credentials
are not included in the diagnostic result. These observations grant no access.

Discovery inspects the supplied directory and its enclosing Git repository only;
it does not recursively discover child repositories, submodules, or monorepo
packages. Worktrees retain separate local checkout identities.
Only the recorded canonical Git identity can join their Conversations into one default Project.
Names, paths, and additional remote aliases cannot establish that equality.
Local-only repositories have no portable remote signal.

Desktop reveals a checkout in the platform file browser through its opaque native identity.
Electron main resolves that identity against local metadata and requires the absolute path to exist.
The renderer cannot submit an arbitrary path or open a `file://` fallback.

Choose New Conversation from the Project header's three-dot actions menu.
The action requires an available exact local Folder.
Choose the Folder chip in the input toolbar to select an eligible local Folder.
A Project with several eligible Folders requires a choice before execution starts.
Changing Folders retains the draft. A pending launch locks its Folder for retries.
Electron main checks the current host, profile, and directory lifetime against the native registry.
On macOS, local Folder checks use a stable volume UUID with the inode and creation time.
A remount can change the filesystem device number while preserving the Folder identity.
A replaced directory or different recorded volume cannot reuse the old native registration.
For a known Git checkout with no Folder registration, Desktop verifies its current Git context and prepares its first execution Folder.
The Project catalog appears before that background preparation finishes.
An unavailable existing Folder requires inspection and is not automatically replaced.
The managed execution API resolves that opaque choice again before it launches the AI Client.
Remote and historical Folders remain available for browsing and Ask when local execution is unavailable.

On the Ask start page, choose a named Project from its card or the Project selector.
Use the shared input toolbar chip to choose an eligible local Folder.
Changing the Project or Folder retains the draft.
Chat uses its own automatic Conversation Folder.

Run `pnpm --filter @koed-labs/desktop test:browser` for the maintained native browser journeys.
They use synthetic Memory and simulated AI Clients in disposable Electron profiles.

### Managed Conversation permissions

Migration `0037` requires an explicit alpha reset if managed execution records
or runner bindings remain. Back up the database, stop runners, and export any
needed execution history before resetting those records. The migration stops
before changing data; it cannot infer immutable launch settings from encrypted
legacy commands. Preserve captured Conversations and Project files. Existing
hidden and disabled Conversation presentation choices are carried forward.

New managed Conversations default to **Full access**. Choose a permission mode
in the Conversation launch settings before starting:

| Mode              | Codex                                                  | Claude Code                      |
| ----------------- | ------------------------------------------------------ | -------------------------------- |
| Supervised        | Read-only sandbox with approvals for untrusted actions | Native default approvals         |
| Auto-accept edits | Workspace-write sandbox with on-request approvals      | Native automatic edit approval   |
| Auto              | Workspace-write sandbox with automatic approval review | Native automatic approval review |
| Full access       | No AI Client sandbox or approval prompts               | Permission checks bypassed       |

Respond to pending approvals in the Conversation. Approve grants one request;
Always allow this session grants the provider's session-scoped permission when
available. Task questions remain interactive regardless of permission mode.

Full access commands run with the runner account's filesystem and network
access, including access outside the selected Project. Koed's file browser,
Team authorization, and execution ownership checks remain independently
enforced; they do not sandbox the AI Client process.

For a new local managed Conversation, the runner uses the selected Project
checkout directly, whether or not it is a Git repository or has uncommitted
changes. The API records a pending source locator and wakes the runner; it does
not declare the execution ready. The runner verifies the canonical path and
execution generation, records the checkout as User-managed, and only then
releases the start command. Koed never removes or resets this checkout.
Multiple Conversations may use the same selected checkout; Koed reserves path
exclusivity only for linked worktrees that Koed creates and owns.

A User may explicitly select a dedicated linked worktree under
`KOED_HOME/managed-checkouts/worktrees`. In that mode the runner additionally
verifies the Git common directory, worktree administration, opaque Koed branch,
immutable base object, and cleanup ownership. A dirty source checkout is not
silently copied or discarded when isolated worktree creation is requested.

Local Codex execution uses the selected AI Client instance's existing
`CODEX_HOME`, normally `~/.codex`, so its authentication, MCP servers, Capture
Hooks, skills, settings, and session history remain available. The selected
Project checkout or explicit worktree is the app-server and thread working
directory. Koed does not create or delete per-Conversation Codex homes.

Execution responses expose only the opaque checkout id, ownership class, VCS
driver, lifecycle, and cleanup state. Absolute paths and Git administration
remain local to the assigned runner. Stopping, settling, hiding, or archiving a
Conversation does not remove its checkout. An owning User may explicitly
request cleanup with `DELETE
/v1/managed-conversations/{executionId}/execution-checkout` after the
execution is terminal. Cleanup succeeds only for the exact clean Koed-owned
worktree with unchanged identity and `HEAD`; User-managed checkouts, dirty or
ignored state, advanced branches, identity mismatches, and partial Git cleanup
fail closed without `git worktree prune` or force deletion.

The assigned runner captures one content checkpoint before and after each
managed prompt under
`refs/koed/checkpoints/<execution>/<generation>/<sequence>/<kind>`. Capture
uses an isolated temporary index and a bounded sequence of bulk Git commands.
It preserves the active index, working tree, branch, and `HEAD`, and fails if
the Project changes concurrently. Ignored files remain outside the checkpoint
according to normal Git behavior. Koed never includes its hidden refs in an
ordinary push.

Prompt commands are complete only after their terminal checkpoint is durable.
If capture fails after the provider accepted the prompt, the command is
requeued as checkpoint-only work and the provider is not called again. Worker
restart recovery uses the canonical User-message identity plus the bound source
generation; missing proof remains indeterminate.

The owning User can read a derived diff with:

```text
GET /v1/managed-conversations/{executionId}/diff?scope=turn&commandId={commandId}
GET /v1/managed-conversations/{executionId}/diff?scope=full
```

The API derives checkpoint generation, refs, and object ids server-side. It
does not accept caller-selected Git refs or paths. Patches are bounded and
encrypted in Postgres; API responses omit hidden refs, local paths, and Git
administration. The runner generates patches from verified checkpoint objects;
checkpoint records and encrypted diffs are retained at the execution authority.
A connected local edge proxies diff reads to that authority under
`managed_file_read`. Denied file content is withheld before patches are generated
or persisted. Checkpoint and file operations ignore Git replacement refs.

An owning User can queue guarded content-only Restore with:

```text
POST /v1/managed-conversations/{executionId}/checkpoints/{checkpointId}/restore
```

Restore requires an idle execution generation and a session or scoped Desktop/device
credential; Personal API Tokens cannot restore or remove checkouts. The runner first records a
recovery checkpoint, proves the checkout still matches it, materializes the
target through a temporary index, preserves ignored files and the active Git
index, and verifies the resulting content tree. Conversation source, provider
history, Memory, branch, `HEAD`, and staged state are not rewound.

The owning User can also queue bounded read-only inspection of an immutable
Git checkpoint:

```text
POST /v1/managed-conversations/{executionId}/files
GET  /v1/managed-conversations/{executionId}/files/{commandId}
```

The POST body selects `browse`, `read`, `search`, or `mention` and supplies
only a normalized root-relative path. The assigned runner resolves the latest
checkpoint or the exact revision returned by an earlier operation. It never
accepts an absolute path, URI, caller-selected Git object, shell expression, or
checkout root. Operations are durable and encrypted; callers read their
bounded result by command id and receive realtime invalidation when it changes. Search retains at most 200 results per page and stops after 10,000
matches. A continuation supplies the previous completed command id, its next
offset, and the same query and checkpoint revision.

Checkpoint file inspection is Git-backed. It serves
regular UTF-8 text, excludes recognized secret paths, ignored content,
symlinks, Git administration, binary data, and unsupported or oversized
content, and applies bounded browse, read, search, and aggregate prompt limits.
A structured `mention` contains no file text in its public command metadata.
When an owning User submits a prompt referencing a completed mention, the
runner reauthorizes and re-resolves that recorded checkpoint content before
supplying it to the AI Client as explicitly untrusted context. Expired, stale,
cross-execution, cross-generation, or changed mentions fail closed.

File inspection requires a browser session or enrolled device credential with
the separate `managed_file_read` operation family. A Personal API Token,
general `managed_execution` credential, Team Membership, Workspace Access, or
Share Grant does not grant file access. Local and remote coordinators relay the
same bounded commands; absolute runner paths and file content are not written
to plaintext queue state, logs, or capability metadata. Live filesystem reads,
writes, Team repository access, and non-Git file authority are not part of this
capability. See
[ADR 0035](./adr/0035-runner-owned-rooted-file-authority.md).

### Inspect and select a repository anchor

On the Project integration branch, `project discover` and `project show` expose
`repository`: identity kind and key, resolution reason, selected remote, root,
branch observation, stable checkout id, and originating device provenance.
Desktop shows the same information in a Project's **Repository anchor** panel.
Select a remote there or choose **Use automatic selection** to remove the local
selection. Invalid selections remain visibly unresolved.

For headless editing, copy the local Project id and checkout id from discovery:

```bash
node packages/koed-server/dist/cli.js project anchor --local-project-id <id> --checkout-id <checkout-id> --remote upstream --json
node packages/koed-server/dist/cli.js project anchor --local-project-id <id> --checkout-id <checkout-id> --reset --json
```

The local selection wins over an associated replicated selection, portable
`upstream`, portable `origin`, and device-local fallback, in that order. Extra
remotes and historical aliases are inspection metadata. They do not contribute
additional repository identities. A reused checkout path receives new checkout
provenance and cannot inherit the old selection. Local editing does not reassign
recorded sessions, establish a Project association, or change Workspace access.
The complete capture and recall behavior is released at the Project cutover;
see [ADR 0064](adr/0064-selected-repository-identity.md).

## Managed terminals

The assigned managed-execution runner owns bounded pseudoterminals in the exact
verified execution checkout. The initial shell profile is the platform's
verified system shell; callers cannot provide an executable, working directory,
environment map, process id, or arbitrary signal. Koed passes a narrow
platform/toolchain environment and deliberately excludes API, database,
encryption, provider, and deployment credentials.

Terminal lifecycle metadata is durable, but input, output, process ids, local
paths, environment values, and captured context bytes remain in runner memory.
Create, list, inspect, and stop use finite HTTPS routes on the assigned runner.
With an upstream coordinator, terminal records reference the local runner binding;
current execution assignment is checked upstream at admission and reauthorization. Interactive input,
resize, interrupt, output, replay, and explicit context capture use a dedicated
reliable WebTransport stream where available and the same bounded protocol over
WebSocket as fallback. Both transports periodically reauthorize the attached
principal, bound pending queues, and detach a slow or revoked client.

Disconnecting the final attachment marks the terminal `detached`; it does not
immediately kill the process. The owning runner stops its process group after
`API_MANAGED_TERMINAL_DETACHED_TTL_MS`, which defaults to 30 minutes. API
shutdown, an explicit stop, or detached expiry sends a graceful group stop and
then a bounded hard stop. After runner restart, an interrupted creation becomes
`failed`; another previously active lifecycle becomes `unknown` rather than
claiming that an unobserved process exited.

Terminal access requires a browser session or enrolled device credential with
the separate `managed_terminal` operation family. Personal API Tokens, Team
visibility, Workspace Access, and Share Grants do not grant it. Output reaches
an AI Client only when the owning User explicitly captures a bounded replay
range and supplies its short-lived, execution-bound reference with a prompt.
The shared source-content policy checks captured text before issuing a reference.
Context caches expire proactively and are bounded per User (16 entries, 1 MiB)
and per runner (128 entries, 8 MiB). The prompt marks resolved bytes as untrusted
context. See
[ADR 0036](./adr/0036-runner-owned-scoped-terminal-authority.md).

Captured Sessions adopt one unambiguous detected Personal Project immediately.
Ambiguous or signal-free captures remain `Unassigned`. Users can move a
Captured Session to another Personal Project in Desktop; that override remains
authoritative across later capture detection. Resetting returns assignment to
the latest automatic detection. Original capture candidates and source context
remain stored separately as immutable provenance. Effective assignment drives
Personal Memory grouping, counts, filters, and Project-scoped recall.

Personal Project assignment never creates, changes, resolves, or authorizes a
Team Workspace link. Team Workspace identity still comes only from explicit
Project linking, and Team access still requires Koed-owned Membership,
Workspace Access, and Share Grant authorization.

Personal Device Sync may use remote-alias overlap to associate local Project
contexts after both devices are active in the same Personal Device Group.
Remote aliases remain evidence only: they cannot authorize membership, merge
conflicting source histories silently, or create a Team Workspace link.
`project forget
--local-project-id <id>` removes the local Project record, including retained
remote-alias history.

## Cross-Identity Sync

Cross-Identity Sync is available only when the complete path is reported by
capabilities. Relationship creation runs on a `local_personal` or `developer`
source after explicit User consent and a validated upstream enrollment whose
device credential includes the `sync` operation family. Remote intake runs only
on `private_vps`, `team_self_hosted`, or `koed_managed_cloud` targets, except
for an isolated `developer` target explicitly enabled with
`KOED_DEVELOPER_TEAM_BACKEND_ENABLED=true`. That local-testing target still
requires application-layer encryption and a ready Cross-Identity Sync Worker.
Personal API Tokens and Capture Hooks cannot exercise this authority.

The source remains usable offline. Canonical changes accumulate in its durable
outbox and resume from the last acknowledged cursor when the target returns.
The target replica is read-only, and Team visibility still requires a separate
Workspace Share Grant after target processing reaches `ready`. Use authenticated
relationship status and redacted `/ops/status` sync metrics to diagnose queue
lag, retries, stale replicas, and failure classes; do not inspect encrypted
package rows as an operational workflow.

`hasSynchronizedRevision` means at least one target revision completed; it may
remain true while a newer revision is processing or after the sync relationship
is revoked. Use `syncState` for current transfer and freshness state. Stale,
processing, and partially available replicas are excluded from Recall. Sync
revocation stops future packages but does not revoke a Share Grant; Share Grant
revocation removes ordinary Team access, starts the independent grant-scoped
retention clock, and does not delete the owner-private target replica. An
untouched pending purge may be canceled by restoring the grant; claimed purge
work cannot be restored.

Target processing reconstructs authorized source records and creates fresh
target-owned embeddings with the target Embedding Service. Source vectors and
source-local Memory Node identities never cross the sync boundary. A complete
summary snapshot revision atomically replaces its predecessor; an authoritative
empty snapshot removes the prior target nodes and embeddings, while an
Event-only package leaves the acknowledged summary snapshot unchanged.

## Personal Device Sync V1

Browser-session PDS routes provide genesis, enrollment challenge, signed group
transitions, key-bundle acknowledgement, scoped status/log/certificate/bundle
retrieval, Personal Sync Policy, and Remote Account Link records. They require
configured Authority signer. Bearer API Tokens and `Koed-Device` credentials are
denied. Stale valid transitions return current signed head without rebasing or
freezing; governance freezes only on verified Authority equivocation or durable
integrity evidence. Membership epoch remains pending until every active device
acknowledges its bound encrypted bundle. Remote Account Link accepts opaque
proof token only and fails closed without server verifier. Tombstone and conflict-resolution routes accept only canonical, active-device or recovery-root authorized records and Authority-countersign final records. Browser sessions initiate requests but cannot authorize them; API Tokens and device credentials cannot initiate them. Device relay routes fetch opaque deletion floors before package service and submit signed tombstone ACKs only after durable local apply. Device revocation stops future key/package delivery, never erases plaintext already downloaded. PDS pause/revoke, local replica removal, Personal deletion, Team Share Grant revocation, Team retention, and hard purge remain separate operations.

Control plane and relay are separate from directed hosted Cross-Identity Sync
and its RSA envelopes. PDS remains `koed/pds/v1` only. Relay endpoints accept
only certificate-plus-request-proof device authentication, initialize a signed
transport, accept resumable encrypted chunks, commit checksums/digest without
decrypting, serve recipient mailbox/chunks, accept signed ACKs, and maintain
per-recipient/per-origin anti-entropy cursors. Policy defaults off and covers
only future closed Captured Sessions. Materialization, Projection, embedding,
and Recall remain device-local.

## KOED_HOME layout

`koed-server` keeps local state under `KOED_HOME`:

- `config/` for `server.json`, `local-ports.json`, `local-app-credential.json`,
  non-secret `device-identity.json`, local Project metadata, and Project-to-Team
  Workspace mappings
- `run/` for `koed-server.json`, `last-verification.json`, content-free
  Transcript Watcher wake state, identity bootstrap/lock state, upstream
  enrollment orchestration state, and supervisor state
- `status/` for aggregate diagnostic-only Transcript Watcher status
- `state/` for content-free Transcript Watcher activation state
- `logs/` for service logs, including `postgres.log`
- `data/` for native database files, including `data/postgres`
- `models/` for embedding model files
- `cache/` for installer metadata and downloaded artifact cache
- `installer/` only when the [standalone Server installer](#standalone-server-installer)
  created this home: ownership record, lock, launcher, the installed package
  and, when needed, a private Node
- `runtime/` for bundled or packaged native runtime binaries

Packaged Desktop and headless local-personal flows both use this layout. Raw host proof stays in user-private platform state outside `KOED_HOME`; copying this layout alone intentionally cannot clone usable device identity. See [configuration](configuration.md#clone-safe-local-device-identity) for paths, POSIX permission checks, and Windows ACL limits.

Run Codex setup through the same surface after `koed start` has made the
API ready:

```bash
node packages/koed-server/dist/cli.js setup codex --json
```

## External dependency mode

Docker Compose is one optional way to provide external Postgres/pgvector,
Redis/queues, and the Embedding Service/model runtime. It is Operator-managed
infrastructure, not the local-personal happy path. Start Docker Desktop before
launching the Compose stack, then let `koed-server` connect to the service URLs:

```bash
pnpm env:setup
docker compose --env-file .env -f examples/docker-compose/docker-compose.yml up -d --build
pnpm desktop:start
```

Advanced Operators can provide the same URLs from `KOED_HOME/config/server.json`
instead of Docker Compose.

## Server / Private VPS Compose

For a server or private VPS style deployment, use the server Compose wrapper.
This runs `koed-server` as the application boundary plus private dependency
services on the Compose network:

```bash
pnpm env:setup
docker compose --env-file .env -f examples/server-compose/docker-compose.yml up -d --build
```

Keep the generated `.env` stable across Compose recreation and upgrades. The
server receives separate Personal, owner-private, and Team Memory encryption
provider settings, along with persistent collaboration cursor and broker
secrets, from that file. Collaboration storage selects the Personal provider
for Personal threads and the Team Memory provider for Team threads. Changing
these settings requires an explicit rotation or rewrap operation. If an
Operator silently regenerates them, existing encrypted data or durable cursors
become unusable.

The server Compose wrapper sets `restart: unless-stopped` on `koed-server`,
Postgres, Redis, and the Embedding Service. Dependency containers therefore
recover after unexpected exits, and a nonzero supervisor exit restarts the
coherent API/Worker set. Manual `docker compose stop` and `docker
compose down` remain stopped until the Operator starts the stack again.

The default local test endpoint is `http://localhost:3300` for the API. In a
real private VPS or Team self-hosted deployment, put a reverse proxy/TLS
boundary in front of `koed-server` and keep
Postgres, Redis, and the Embedding Service private.

Because the database is private inside this wrapper, create API Tokens from
inside the server container:

```bash
docker compose --env-file .env -f examples/server-compose/docker-compose.yml exec koed-server \
  pnpm api-token:create --owner-email local@koed.ai --name "Codex"
```

Do not point normal AI Client integrations directly at this remote/server API.
Each User's AI Client MCP adapter and Supported Capture Hook should normally use
that User's local `koed-server`. That server supervises an authenticated Local
AI Runtime, which hosts Codex, Claude, and Pi Transcript Watchers. External runtime mode does not
run either user-local component. Transcript roots default to
`CODEX_HOME/sessions` and may be replaced with explicit local roots. Each
Supported Capture Hook wake completes one bounded, paginated discovery sweep,
with concurrent wakes coalesced into a refreshed sweep. A Stop boundary also
schedules one trailing catch-up so records that Codex flushes after the Hook
returns do not wait for the next incoming message. While a canonical cursor has
an open turn, the watcher also rechecks only that transcript with bounded
backoff until it consumes terminal evidence. A one-second catch-up tick checks
only a bounded rotation of known sources and the newest discovery page,
covering missed Hook and filesystem delivery without continuous full scans.
Claude capture uses content-free lifecycle signals and reads provider-native
Conversation Sources from configured Claude home. Pi capture uses content-free
extension wake signals plus periodic discovery of persistent Pi JSONL sessions;
see [Pi integration](pi-integration.md). The
local `koed-server` then registers this server as an upstream and routes
approved Team Workspace recall, Share
Grant, sync/offload, or remote capture-bearing operations through local-edge
policy. This keeps watcher capture in Personal Memory and avoids exposing
upstream/cloud/device credentials to MCP, Transcript Watcher, or Capture Hook
processes.

### Bundled-local native runtime

Set `KOED_DEPENDENCY_MODE=bundled-local` to let `koed start` launch
native Koed-owned Postgres/pgvector and Embedding Service runtimes under
`KOED_HOME` and default the API/Worker queue backend to `local`. Redis is not
required for queues in this mode unless `WORK_QUEUE_BACKEND=bullmq` is
explicitly set; with BullMQ, Redis is Operator-managed external infrastructure.
The Postgres-backed local queue permits one Worker runtime at a time through a
session-scoped database advisory lock. If that process exits unexpectedly, its
database session releases the lock; the replacement Worker then immediately
requeues interrupted jobs without consuming an attempt or waiting for their
ordinary processing lease. After a confirmed completion the Worker yields
and checks that queue again without the idle polling delay. Each claim still
selects the highest-priority available job. An empty queue, failed attempt,
or lost lease retains the normal polling delay. When a live Memory embedding
interrupts Historical Import embeddings, the Worker yields up to 20 ms after
the live job so an immediate Recall can reach the Embedding Service before
another non-preemptible request starts. Consecutive history jobs and
consecutive live jobs do not incur this delay.

Desktop keeps its generated Personal API Token across normal restarts. Startup
validates the persisted token against the active local database and only
replaces it when the token is missing, revoked, expired, or no longer present
after a database reset.

Desktop records completion of its first-run guide under the active `KOED_HOME`
rather than browser storage, so the setup state is durable and isolated per
local installation.

Bundled-local mode is native-only. Native Postgres binaries should be available under `KOED_HOME/runtime/postgres/bin` or `KOED_POSTGRES_BIN_DIR`, including `psql`, `pg_dump`, and `pg_restore` for backup/restore operations, and the Embedding Service needs `embedding-service/dist/index.js`, `KOED_HOME/runtime/llama.cpp/llama-server`, and model assets. The llama-server launcher selects the packaged CPU, Metal, or CUDA payload according to the verified acceleration policy; it does not change the stable runtime path. When `KOED_TEAM_COLLABORATION_ENABLED=true`, the local Privacy Filter Service also requires its packaged service entry and pinned Transformers model assets under `KOED_HOME/models/privacy`. Personal-only bundled-local and Desktop startup do not start that service or require its model. Packaged native runtime assets no longer include Python standalone files or `embedding-service/.venv/bin/python`; `KOED_EMBEDDING_PYTHON_BIN` is not used by the supported bundled-local path. `pnpm local:setup` builds the workspace, runs runtime install, and installs both the embedding and Privacy Filter models; the README Quickstart instead leaves runtime and model installation to Desktop's first launch. Packaged Desktop checks only the models required by its active Team collaboration setting. Source-checkout `vendor` and `apps/embedding-service` paths remain development fallbacks only; packaged mode rejects those fallbacks unless `KOED_ALLOW_PACKAGED_SOURCE_FALLBACK=1` is set for developer diagnostics. `KOED_BUNDLED_POSTGRES_MODE` and `KOED_BUNDLED_EMBEDDING_MODE` are deprecated and ignored. Missing native resources fail with setup guidance instead of falling back to Docker Compose. Docker Compose is available only as an Operator-selected external dependency starter.

The release provider selects its native catalog by host: Linux x64 requires glibc 2.35 or later; macOS arm64 requires macOS 14 or later and uses the Metal backend. The selected target must have a separately reviewed compiled pin; a missing pin fails before download. No macOS release payload is currently qualified or pinned. CUDA options and validation are Linux-only; a forced CUDA execution policy is rejected on macOS. Authenticated payloads are verified and probed before activation under the existing lifecycle lock. On macOS, the staged Metal launcher must report a Metal device with `--list-devices`; this is not an inference or GPU-allocation test. macOS staging and admission reject empty directories and nested directories under `llama.cpp/metal`. Admission also checks frozen file paths, required PostgreSQL tools and extensions, Metal launcher, Mach-O architecture and type, scripts, timezone data, and inventory before any probe. The provider accepts the legacy Linux schema-1 catalog or schema-2 `{ schemaVersion: 2, linux, macos }`, where each target is a schema-1 catalog or null and the macOS catalog has `cuda: null`. Release packaging must separately verify both target pins against reviewed artifacts before emitting schema 2; its current pin verification remains Linux-only.

On macOS, Linux, and WSL, Homebrew is one selected provisioning path for the native runtime assets under `KOED_HOME`:

```bash
pnpm runtime:status
pnpm runtime:install
```

`runtime status` is diagnostic-only and never installs packages. `runtime install` may run `brew install postgresql@17 pgvector llama.cpp` when packages are missing, then links selected binaries under `KOED_HOME/runtime` and records install metadata under `KOED_HOME/cache`. The default embedding model is installed separately with a pinned URL and SHA-256 checksum:

```bash
pnpm models:install:embedding
pnpm models:install:privacy
```

Set `KOED_EMBEDDING_MODEL_URL` and `KOED_EMBEDDING_MODEL_SHA256` only when installing a custom embedding model artifact.

### WSL development

Run Koed inside WSL as Linux tooling. Keep `KOED_HOME` on Linux filesystem paths such as `/home/<user>/.koed`; do not point bundled-local runtime state at Windows paths. Use the same `pnpm install`, `pnpm build`, `runtime status/install`, `models install`, `start`, `status`, and `doctor` commands from WSL.

Windows host clients can usually reach Koed through WSL localhost forwarding at `http://localhost:<API_HOST_PORT>`. If localhost forwarding is not available, resolve the WSL IP from inside WSL and use that address instead:

```bash
wsl.exe hostname -I
```

Then use `http://<WSL_IP>:<port>` for the API. Native Windows packaged app support is not shipped in this build; use WSL for Windows development.

### Packaged Desktop first-run

Personal Desktop onboarding proceeds through hardware choice, local setup, AI Client connection,
Memory Model selection, and completion. The opening screen shows Kin and
**Get Started** opens the hardware choice without changing configuration or downloading CUDA.
The page shows the embedding model separately from CPU, CUDA, or Metal processing.
Fresh Linux setup selects CPU; supported Apple Silicon selects Metal. Existing
saved preferences are retained. GPU detection is host capability, not evidence
that the embedding model has run. Unknown GPU detection still permits CPU.
**Continue** authorizes setup with the reviewed choice. Operator-managed or
external processing stays read-only. Restored drafts are checked against current
configuration before they can be applied and never replay consent automatically.
Status text and progress appear once setup begins. Onboarding follows the system appearance with
no theme toggle. Kin can be dragged to spin; a fast spin briefly startles it.
Reduced motion disables release momentum. The local workflow retains its existing steps;
progress reflects completed steps and actual download bytes. Download progress
streams from the installer into Desktop with a transferred-byte readout. The bar
uses fractional progress between percentage labels; steps without a known total
show an activity indicator within the current step instead of a timed estimate.
Checksum verification remains part of setup and completion requires its success. Retry retains
completed installation work. Reopening during a run inspects its current state
and continues checking until it ends, even when the original window's progress
subscription is gone. Long setup errors and expanded connection details scroll
within the window so recovery controls remain reachable.
After setup, the authenticated Embedding Service reports the active CPU, Metal,
or CUDA backend. CPU fallback, stopped services, and unavailable observations
remain distinct. The saved preference and this live status also appear in
Settings → Services → Hardware Acceleration.

CUDA is an optional explicit download on supported Linux NVIDIA devices. Its
selection shows catalog-derived download and free-disk requirements, including
any required CPU core update. Setup runs in this order: admitted CPU runtime,
pinned embedding model, optional CUDA installation and model-backed inference
validation, services, AI-client integration discovery, and final verification.
Desktop saves that verification result so the final onboarding check can confirm
core setup after AI Client connection, history confirmation and Memory Model selection.
The extra acceleration step is included only after explicit opt-in. Validation
checks offload and CPU/GPU vector agreement; device discovery alone cannot
complete it. Automatic processing is saved only after successful installation.

Linux hardware choice and CUDA host validation share executable discovery for
`nvidia-smi`: `/usr/bin`, `/bin`, `/usr/local/bin`, `/usr/local/nvidia/bin`, then
WSL's `/usr/lib/wsl/lib`. Each candidate must be an executable file. Desktop does
not require a shell PATH change or a symlink for WSL. Both paths still require
NVIDIA driver 550.54.14 or later and a loadable `libcuda.so.1`, followed by the
model-backed validation above. In WSL, the Windows NVIDIA driver supplies CUDA;
follow [NVIDIA's WSL guide](https://docs.nvidia.com/cuda/wsl-user-guide/) rather
than installing a Linux display driver inside the distro.

Cancel is available while CUDA work can still stop before activation. Desktop
waits for downloads/probes and staging cleanup. **Retry step** rechecks successful
prerequisites; **Continue with CPU** retains the core, model, and any safely
installed CUDA payloads, then continues normal setup. After activation or an
interrupted observation, Desktop rereads actual state and does not claim an
automatic rollback. A newer explicit stop prevents automatic service recovery.

Window reload does not cancel authorized work. Main owns the operation and both
onboarding and Settings reconnect to its current ID and sequence. Local receipts
record whether setup or a processing change was interrupted by main exiting.
Reopening checks persisted assets, configuration, and live service state; it
does not resume an installation from a draft or replay an old consent. Review the
current processing choice before an explicit retry.

After core setup, Koed initially selects the AI Clients it detects. Selection and discovery do not configure them. **Connect**
authorizes changes to the selected AI Clients only. Failed connections and sign-in
requirements remain visible and can be retried independently. At least one ready,
authenticated AI Client is required before **Let’s go** saves completion.
After connecting clients, choose the client, model, and reasoning level for your
four memory tasks. Onboarding preselects the first connected client with a usable
model, in the order shown on the AI Clients screen. It suggests GPT-6 Luna for Codex and Haiku 5.5 for
Claude Code, both with Medium reasoning when supported. If the client does not
offer its suggested model, onboarding selects the first named model in its catalog.
If Medium is unavailable, it selects the model’s first supported reasoning level.
Select **Save and continue** to use that choice. If no
connected client offers a usable model, go back to AI Clients or select **Set
up later**. You can change this choice in **Settings → AI models**.

Settings retains agent customization and **Run setup again**; the earlier onboarding chat
and memory demonstration are no longer part of this flow. Capture, recall, and
service ordering retain their existing implementations.

Client connection errors show a short recovery message; **Details** reveals
diagnostic text when available. Sign-in guidance stays visible. Onboarding uses
the status returned by the command store's post-operation check, without a second
aggregate scan. A failed check cannot reuse earlier healthy status to allow
completion. **Let’s go** checks setup and client readiness concurrently; concurrent
status requests share one in-flight probe, with no completed-result cache. AI Client
setup, repair, and checks refresh capabilities only for that client’s driver.
A targeted refresh waits for earlier discovery to finish before checking the new
configuration. A full refresh that overlaps a targeted refresh waits and then
discovers all instances, keeping other AI Clients' snapshots current.
Fresh installation evidence allows an AI Client to be selected before its first
capability snapshot exists. Connection must still confirm current capabilities
and authentication before that client can satisfy the completion requirement.

When Desktop starts with `KOED_TEAM_COLLABORATION_ENABLED=true`, open
Settings → General → Optional tools to set up Privacy Filter. See
[Desktop Settings](desktop-settings.md#general) for the setup controls.
The legacy Team-enabled setup screen also offers Privacy Filter before core
setup because local Team services require its runtime and model. Command-line
setup stays in Optional tools. **Download and install** authorizes
installation of the runtime and the separately pinned model. Opening Preferences
does not download either asset. The total download size is unknown until each
transfer supplies its size.

The installer authenticates both assets and runs a synthetic masking example.
It then activates the runtime and starts Koed when the remaining core assets are
installed. If storage or embedding assets are missing, complete **Get Started**
or **Retry setup**. This pending state does not report Privacy Filter as ready.
Required Team sharing stays blocked until the service passes readiness.

The trusted version-matched Desktop control plane supplies the expected manifest hashes.
Downloaded sidecars cannot replace those pins. The private installer bridge
accepts offline archive and manifest paths, but Desktop does not expose an
offline file picker. The model still needs its pinned files in the local cache.
Personal-only operation, external services, and remote connections do not
require these local downloads. See
[Optional Privacy Filter installation](optional-privacy-installation.md) for
provider selection, cancellation, retry, and recovery.

Packaged Koed Desktop starts its managed local-personal `koed-server` with `runtimeMode=local-personal`, `dependencyMode=bundled-local`, and `WORK_QUEUE_BACKEND=local`. First run resolves `KOED_HOME`, persists the public service and private inference child ports in `KOED_HOME/config/local-ports.json`, and uses the same inspect-before-change setup workflow as source Desktop. Allocating the child ports per Koed home allows independent local installations to run concurrently without sharing model processes.

Fresh Linux Desktop setup uses the independent release CPU core on supported
x64/glibc hosts. Compiled catalog pins, checksum admission, compatible core/add-on
revisions, stopped-runtime ownership locks, and atomic selection remain required.
The verified private Desktop supervisor carries installation authority; renderer
input cannot supply an executable, artifact URL, hash, or ownership capability.
Once selected, native embedding and Postgres executables must come from that
admitted selection. Missing selected files fail rather than silently choosing a
different bundled executable. A compatible older core remains usable.

Existing Homebrew or combined packaged providers retain their provisioning path;
Desktop does not silently migrate them to release composition. On a fresh
Mac, Desktop asks the supervisor for its release plan. A qualified Swift MLX
plan uses the same release provider as the CLI for both MLX and CPU.
Other new Macs keep the packaged-assets/Homebrew decision. Unsupported hosts
and unavailable catalog assets produce an actionable setup failure. Native Windows packaged support and
WSL qualification are not established by these Desktop changes.

`desktop:package` and `desktop:package:smoke:mac` build unsigned/ad-hoc local smoke artifacts. `desktop:package:internal:mac` prepares unsigned macOS `dmg` and `zip` outputs for internal testing, including packaged native runtime assets when `KOED_NATIVE_RUNTIME_SOURCE_DIR` is set. Production `release.yml` uses electron-builder's built-in Developer ID signing/notarization after protected `desktop-release` environment approval. Reviewed `main` build hooks share the credential-bearing process. Signature/team/staple checks, packaged smoke, composition policy, and checksums gate publication. Manual asset recovery is disabled; old rebuilds require patch releases. Administrator credential/environment setup and first signed release clean-Mac acceptance remain required; see [Desktop notarization](desktop-notarization.md).

Run the bundled-local smoke workflow to verify the native control-plane path
with an isolated temporary `KOED_HOME` and temporary host ports:

```bash
pnpm smoke:bundled-local -- --full --install-runtime --json
```

`--install-runtime` explicitly runs the Homebrew-backed runtime install for the
temporary `KOED_HOME` before native resource checks. The smoke workflow skips
explicit model installation unless `KOED_EMBEDDING_MODEL_URL` and
`KOED_EMBEDDING_MODEL_SHA256` are configured. `--full` adds API Token creation,
Capture Hook-like personal ingestion, Projection, local queue/embedding work,
Memory Answer evidence retrieval with a unique marker, API readiness,
and cleanup through `koed stop --json`. Missing native binaries or model
assets fail clearly instead of falling back to Docker.

On Apple Silicon, validate the Metal runtime on real hardware with a clean
temporary Koed home and a forced backend:

```bash
KOED_EMBEDDING_ACCELERATION=metal \
  pnpm smoke:bundled-local -- --full --install-runtime --json
```

For a packaged candidate with native assets and an eligible installed GPU backend,
add `--verify-acceleration` to the packaged Desktop smoke. It uses the real Desktop
manager to switch CPU → automatic, generates synthetic embeddings on each backend,
and checks the model digest, vector dimensions, CPU/GPU agreement, and independent
Privacy state. It does not download CUDA. Keep exact-build evidence and qualify
release-native artifacts separately from Homebrew-based development smoke assets.

The command must pass capture, persisted embedding, and semantic Recall. The
Embedding Service startup event must report `acceleration_backend` as `metal`
with `gpu_layers` set to `all`. Repeat once with
`KOED_EMBEDDING_ACCELERATION=cpu`; it must use the same pinned model and runtime
while reporting zero GPU layers. A forced Metal run that cannot discover or
start Metal must fail rather than silently use CPU.

Koed Desktop exposes CPU/GPU processing in Settings → Services → Hardware
Acceleration. The preference is stored in `KOED_HOME/config/server.json`;
changing it restarts running local Koed services. A stopped installation remains
stopped. An explicit Operator environment policy remains authoritative and makes
the control read-only. **Settings → General → Graphics** controls Desktop rendering.

Hardware status uses the same service tokens as startup. Source checkouts prefer
environment variables set before launch, then `.env` values, then saved tokens.
Packaged builds ignore `.env` unless the Operator selects a file with
`KOED_ENV_PATH`. When the Desktop supervisor runs, status uses its active service
tokens.

The setup progress bar does not move backward while Koed checks downloads.
A new setup run starts from the steps already complete.

Accelerated embedding models unload after five idle minutes by default and reload
on the next request. Set the corresponding idle-unload value to `0` only when keeping
the model resident is an intentional resource decision.

Run the manual CPU/GPU comparison through the production Embedding Service
path after installing the pinned model and a verified accelerated runtime:

```bash
pnpm embedding:benchmark -- \
  --llama-server "$KOED_HOME/runtime/llama.cpp/llama-server" \
  --gpu-backend cuda \
  --output ./embedding-acceleration-report.json
```

Use `--gpu-backend metal` on Apple Silicon. The benchmark uses generated,
Memory Event-shaped 256, 1024, and 2048 token classes and reports process cold,
idle wake, warm throughput, RAM, available VRAM telemetry, and CPU/GPU vector
agreement. It is manual hardware validation and does not run in normal CI.

### Swift MLX release candidates

The next stable release includes both Swift MLX and GGUF. The CLI and
Desktop use the same installer and default to MLX on eligible fresh Macs.
Existing installs keep their selected runtime. See the
[qualification procedure](swift-mlx-qualification.md) for release checks.

On an eligible fresh Mac, Desktop recommends **Metal acceleration with MLX**
in the hardware step. **CPU processing** selects GGUF. Each option shows the
combined runtime and embedding model download size in decimal MB. Selecting a
card updates the model summary. **Continue** applies the choice and starts
setup. Operator-managed settings remain read-only.

Before offering MLX, Koed checks for native Apple silicon,
macOS 26 or later, a working Metal device and command queue, and any
[release exclusions](release-promotion.md#swift-mlx-candidates-for-apple-silicon).
New chips and macOS patches do not need individual approval for fresh setup.
If the initial check fails, the existing GGUF path remains available.

Koed checks the PostgreSQL data directory, including any
`KOED_POSTGRES_DATA_DIR` override, before treating a home as new. It checks
again before activation. Existing GGUF installations keep GGUF during
automatic setup, upgrades and repairs.

For a new MLX selection, `runtime install` downloads or reuses the pinned
model. Downloads time out after 30 seconds without a response or new data.
Koed verifies the checkpoint and tests Metal inference before activating a
new or updated MLX runtime. If an update fails either check, the previous
runtime stays selected. Run `koed models install --kind embedding` to repair
a missing or damaged checkpoint before retrying the update.

The worker records model checksums in lowercase. If an MLX embedding fails
the same model checks that Recall uses, Koed queues the affected source
for repair. Valid embeddings remain available.

#### Compare embedding contracts

Run a read-only check of the [compiled compatibility policy](adr/0071-embedding-space-compatibility.md).
Use a producer name (`gguf-cpu`, `gguf-metal`, `gguf-cuda`, `mlx-metal`)
or an exact producer contract digest on each side.

```sh
koed runtime compatibility --query mlx-metal --document gguf-metal --json
```

The three results cover Recall, completed work and artifact import.
`exact_contract` and `qualified_pair` describe only the contract check.
The command never opens a database, checks access, attests a stored row
or authorises a switch. Unknown contracts return a nonzero exit code.
The release policy allows local Recall and completed work in both
directions between MLX and GGUF on CPU or Metal. It excludes CUDA and
cross-runtime imports.
A separately verified local switch receipt applies only to its own database.

When a verified local selection permits mixed Recall, Koed checks coverage
within the authorised search scope. Before scoring a vector from another
engine, Koed checks its content hash against the full current embedding
input, including any summary anchors. A memory with no usable vector makes
the semantic search incomplete. Other eligible results remain available.
Replicas of the same source and revision share a result slot. A local
selection grants no permission to import or forward an artifact.

Personal Device Sync checks that the signed artifact refers to the accepted
source package and the current local source. On repeated delivery it verifies
that the mapped vector still exists, matches the payload and remains active.
A deleted source or changed vector cannot become available through replay.
A peer with a different, unapproved embedding contract can still sync the
eligible source.

The Worker checks for a complete result before requesting inference.
After a runtime switch, Personal Device Sync skips work claims for sources
with a complete, compatible local result for the current revision and text.
Reusing that result locally does not allow the device to publish it under
the new model's identity.
For a source mapped by Personal Device Sync, it verifies the active
claim, exact work identity, device membership and generation before
inference and again when saving the result. A changed claim or replication
policy causes the write to roll back. Leave pending work with its current
authority while connectivity recovers.

#### Inspect historical GGUF coverage

On a stopped bundled-local installation with a verified release GGUF core,
run the following command before considering a switch.

```sh
koed runtime status --provider release --check-gguf-index --json
```

Koed uses the bundled PostgreSQL executable in single-user mode with a
read-only transaction. It opens no listener. PostgreSQL can write normal
recovery and shutdown records. The report contains aggregate counts only.
`eligible` includes both verified sources and compatible `historical` sources.
Older versions of Koed did not record a processing contract. For a local
switch, Koed accepts those GGUF embeddings when they match the bundled
Qwen3 model and pass the source, chunk and vector checks. They stay
searchable and count as completed work without re-embedding. A custom
service that produced indistinguishable records receives the same treatment.
This does not grant permission to transfer embeddings between devices.

Koed records the origin of new Hosted Personal imports. These embeddings
can still be used with their original model. They count as unsupported
during a runtime switch because the local compatibility rule excludes
hosted producers. Disabling replication preserves that origin.

`blocked` counts unresolved history, unsupported settings, invalid data
and incomplete chunks. The offline check cannot verify encrypted source
text. Team entries and live claims are reported separately. A successful
exit means the inspection ran. Review the switch before activating it.

#### Review a switch between GGUF and MLX

On Apple silicon with macOS 26 or later, builds with both Mac runtimes
offer a switch in either direction. Your installed runtime must match
the corresponding package in the catalog. Koed keeps your memories
and reuses verified embeddings. If Koed cannot verify all sources, it
keeps your current runtime.

Desktop onboarding starts with your
current engine selected. Choose another engine and select **Review**.
In **Settings → Hardware Acceleration**, choose **MLX on Metal**,
**GGUF on Metal** or **GGUF on CPU** under **Processing**. When you
change engines, select **Check**. Koed checks compatibility before
asking you to confirm the switch. To change between CPU and Metal
within GGUF, select **Apply**.

Review briefly stops running local services to check the database, then
restarts them before you decide. A stopped installation stays stopped.
A newer explicit stop takes precedence. Opening Settings or inspecting the
available destinations does not stop services. Check the download size
and required disk space. **Cancel** keeps your setup. If the check
fails, choose **Go back**. After confirmation, Desktop stops running
services again and checks any memories processed while you were deciding.
The switch can proceed if all memories pass and the database, permissions,
work claims, runtime, processing policy and download requirements still match.
When returning to GGUF, removing the last historical GGUF source during
review does not by itself require another confirmation.
If a cached model or runtime goes missing, Koed keeps the current selection
and asks you to review any new download. Select **Check** to review the
change again. Desktop checks the active backend on restart.
A stopped installation or CLI switch requires
the exact index you reviewed.

An empty `EMBEDDING_MODEL_KEY` in the local profile lets the selected
engine supply its default model to the Worker and Embedding Service.

For the CLI, stop the bundled installation and choose a target.
Use `mlx-metal` for Swift MLX, `gguf-metal` for GGUF with automatic
acceleration after a Metal check, or `gguf-cpu` for GGUF on CPU.

```sh
target=gguf-metal
koed runtime status --provider release --check-embedding-switch "$target" --json
```

Review the current engine and acceleration preference, verified source
counts, cached assets, download size and required and available disk space.
On a stopped installation, `currentPolicy: auto` describes the preference.
Check the actual backend after startup.

An incompatible model or processing contract, invalid or incomplete sources,
active device claims and Team embeddings block activation.
If `allowed` is true, set `planId` to the returned value and confirm the
same target.

```sh
koed runtime install --provider release --dependency-mode bundled-local \
  --confirm-embedding-switch "$target:$planId" --json
```

Koed checks the requested backend with a test inference and rechecks the
stopped index before selecting the new runtime. Existing vectors keep
their original identities. A changed index, work authority, configuration
or release can invalidate the plan. Review a new plan after additional
writes and for every return switch. A failed Metal probe never selects CPU
or another engine automatically.

#### Recover after a compatibility rule changes

A release can remove a destination without disabling a working installation.
A saved review expires when its policy changes. New installations that have
switched use a receipt specific to the selected direction. Previously issued
receipts tied to an entire policy remain limited to that policy.

If startup reports that Koed cannot verify mixed Recall or completed work,
leave services stopped. Use the [CLI review](#review-a-switch-between-gguf-and-mlx)
for the other engine. For example, from MLX, review `gguf-metal` or
`gguf-cpu`. GGUF can read its own compatible historical embeddings even
if MLX loses permission to use them. GGUF still needs permission to use
stored MLX embeddings. The review verifies the installed files and checks the
original database with the current rules. Only confirm an allowed plan.
The installer checks coverage again and runs the destination model before
activation. If no destination qualifies, keep the installation intact and
obtain a release with a verified recovery path. Reinstalling the same
runtime cannot restore a withdrawn permission.

#### Earlier one-way GGUF to MLX switch

The [one-way switch](adr/0031-verified-embedding-acceleration.md#opt-in-gguf-to-mlx-migration)
requires separate release qualification for the exact Mac and model pair.
Current builds use the bidirectional review above. On an older release
with one-way approval,
stop Koed and leave processing on Automatic. Desktop onboarding starts on
**Keep GGUF**. Choose **Switch to MLX**, then **Review**. Koed checks
Metal availability, free space and the local index again. Review the download
size before confirming **Switch to MLX**. If a check fails, choose **Go back**
to return to your processing choices. Cancel returns to **Keep GGUF**.

For a headless bundled-local release, inspect the stopped installation first.

```sh
koed runtime status --provider release --check-mlx-switch --json
```

If `allowed` is true, review the plan and use its `planId` to confirm.

```sh
koed runtime install --provider release --dependency-mode bundled-local \
  --confirm-mlx-switch "$planId" --json
```

The check opens the bundled PostgreSQL cluster in single-user mode without
a listener. A read-only query verifies every active embedding. PostgreSQL
can write its normal recovery and shutdown records. Koed blocks the switch
for unknown provenance, incomplete sets, active embedding claims, Team
vectors or custom processing settings. Older rows without a verified local
processing contract stay on GGUF. The schema update leaves those rows unchanged.

Koed verifies the MLX checkpoint and runs Metal inference before activating
the runtime and local retrieval rule together. If setup stops before activation,
GGUF stays selected. Check runtime status and review a fresh plan before retrying.
After activation, MLX handles new memories and searches. Existing GGUF vectors
remain searchable without re-embedding. Rankings can change. The exception
applies only to this local database. Sync and import still require matching
artifacts. This earlier receipt alone grants no return switch.

#### Validate or repair the selected runtime

The selected native receipt determines which model the embedding model
installer provisions. The MLX checkpoint includes configuration, tokenizer and
weights. Koed verifies the complete set before activating the directory.
The Embedding Service starts a private loopback child and waits for a real
Metal probe. Idle unloading stops the child after five minutes by default.
The next embedding request restarts it. A delay of zero disables unloading.

On a running bundled installation, `koed status --json` and
`koed doctor --json` report the runtime, requested policy, observed backend
and idle delay when authenticated health is available. These checks leave
an idle model asleep. With Koed stopped, `koed runtime validate --json`
verifies the selected release and model and runs a small inference check.
On macOS, automatic GGUF validation requires Metal. An explicit CPU policy
checks CPU execution.

If MLX fails repeatedly, check the runtime status, available memory and
Metal availability. Run `koed models status --kind embedding --json` and use
`koed models install --kind embedding` to repair a changed checkpoint.
An MLX failure never triggers a CPU download. Existing GGUF installations
retain their embedding identity. A CPU transition requires a compatible
GGUF index and is blocked on an incompatible installation.

For a fresh CPU install, set `KOED_EMBEDDING_ACCELERATION=cpu` consistently
for installation and startup. For an MLX installation with an existing
database, [review a switch to GGUF on CPU](#review-a-switch-between-gguf-and-mlx).
For the earlier direct CPU path on an empty home, stop Koed and
run `koed runtime status --provider release --json`. Review `cpuTransition`
for additional bytes, free space, and index restrictions. A confirmed change
is available only before a database has been initialized, with a reviewed
GGUF package and no conflicting Operator override. In Desktop, select CPU
and review the download before applying. In the CLI, use the current
`selectionId` from the preview.

```sh
koed runtime install --provider release --dependency-mode bundled-local \
  --confirm-cpu-switch "$selectionId" --json
```

The switch probes CPU inference before activation. The CPU preference takes
effect when the verified GGUF selection becomes active. After an interrupted
install, inspect runtime status again. If MLX is still selected, review the
current preview before retrying. If GGUF is active, the ordinary release
install command finishes saving the preference without another switch.
Choosing automatic processing again retains GGUF. To return to MLX,
review a switch to `mlx-metal`.
Never remove a database or relabel existing embeddings to allow a switch.

The separate [MLX benchmark](../benchmarks/embedding-service/mlx/README.md)
compares native Swift and Python implementations of Qwen3 8-bit with
llama-server Metal on Apple silicon. It includes a check for query
compatibility with existing GGUF vectors. The experiment leaves the installed
Embedding Service unchanged.

Packaged Desktop smoke now exercises the packaged Electron bundle with a temporary `KOED_HOME`, unsets `KOED_REPO_ROOT`, and verifies daemon start/status/reconnect/stop without checkout fallbacks. For CI or diagnostics when native assets are absent, run:

```bash
pnpm desktop:package:smoke:mac -- --missing-assets --json
```

When packaged native assets are staged, omit `--missing-assets` to let smoke install packaged runtime assets, start the daemon, and reach a healthy local stack. See `docs/desktop-internal-artifacts.md` for internal unsigned DMG/ZIP install/open, Gatekeeper-warning, runtime status/doctor, and cleanup instructions. Signed production releases use the normal launch check in `docs/desktop-notarization.md`, without Gatekeeper bypasses.

If dependency ports conflict with another local app, start the external dependency stack with alternate host ports and pass matching explicit URLs to `koed-server`:

```bash
REDIS_HOST_PORT=16380 EMBEDDING_SERVICE_HOST_PORT=3801 docker compose --env-file .env -f examples/docker-compose/docker-compose.yml up -d --build
KOED_DEPENDENCY_MODE=external API_HOST_PORT=3300 REDIS_URL=redis://localhost:16380 EMBEDDING_SERVICE_URL=http://localhost:3801 node packages/koed-server/dist/cli.js start
```

### Koed Desktop

Koed Desktop is the Electron control surface for the same local control plane.
It wraps `koed-server`, shows service status, and can start the supervisor,
run Codex setup, run doctor, and explicitly trigger Homebrew-backed runtime
install with Operator confirmation. Packaged Koed
Desktop starts its managed local personal server with bundled-local native
runtime defaults unless the Operator explicitly overrides runtime/dependency
mode; source-checkout Desktop keeps the bare developer default and uses explicit
external dependency configuration.

```bash
pnpm --filter @koed-labs/desktop start
```

For local packaged-native smoke with Homebrew/Linuxbrew-provided assets, stage the native runtime first and pass it into packaging:

```bash
pnpm native-runtime:stage:homebrew -- --out /tmp/koed-native-runtime --force
KOED_NATIVE_RUNTIME_SOURCE_DIR=/tmp/koed-native-runtime pnpm --filter @koed-labs/desktop package:mac
```

The Homebrew staging helper copies Homebrew/Linuxbrew Postgres/pgvector and llama.cpp assets only. It no longer requires or packages an Embedding Service Python virtualenv, and it does not create release-quality redistributable native runtime assets.

For renderer development only:

```bash
pnpm --filter @koed-labs/desktop dev
```

## LCM Smoke Test

`pnpm smoke:lcm` expects a disposable Docker Compose stack using the small LCM
smoke profile. The profile lowers the LCM thresholds and raises only the local
write limit needed for the test; it does not change product defaults.

```bash
docker compose --env-file .env -f examples/docker-compose/docker-compose.yml up -d --build postgres redis embedding-service
# In another shell, run koed start with scripts/lcm-smoke.env loaded before pnpm smoke:lcm
pnpm api-token:create --owner-email smoke@example.local --name lcm-smoke
MEMORY_API_TOKEN=<token> pnpm smoke:lcm
```

## Core readiness and AI Client diagnostics

`setup core --json` is client-neutral. For a local runtime, it validates or
creates the User-owned Personal API Token used by the Local AI Runtime without
changing Codex, Claude Code, or Pi profiles. `doctor --json` persists final
verification state; `setup core` does not record final verification. `setup
codex`, `setup claude`, and `setup pi` are explicit profile operations.

Status and doctor always print AI Client diagnostics. In `developer` and
`local-personal` modes, API, storage, queues, Embedding Service, Local AI
Runtime, MCP artifacts, and the Personal API Token affect core health. In
`external` mode, the server does not supervise a Local AI Runtime, so a missing,
invalid, or revoked `MEMORY_API_TOKEN` is Diagnostic Status only. It does not
prevent healthy startup. Zero configured AI Clients is valid core state. LCM
Summary Service process health is reported separately from client/model
assignment readiness.

## Production Notes

Operate production and private VPS installs as `koed-server` plus dependencies.
Keep Postgres, Redis, and the Embedding Service private. Expose only the
browser/API-facing `koed-server` surface through your reverse proxy. Set strong
`API_DATA_ENCRYPTION_KEY`, `API_TOKEN_PEPPER`, `EMBEDDING_SERVICE_TOKEN`,
database password, and Redis password. Use TLS at the reverse proxy if the
server is reachable beyond localhost.
`API_TOKEN_PEPPER` remains a required Operator-controlled hashing secret in
external deployments; `MEMORY_API_TOKEN` is not a Team backend setting. Browser
sessions establish User identity, and Team Membership plus roles authorize Team
operations. A Personal API Token authenticates a User's AI Client integration
and is not an administrative account.
For hosted/private database role hardening and the RLS decision, see
[hosted-database-roles.md](hosted-database-roles.md).

Local personal deployments may keep operational Memory rows in Postgres unless
app-layer encryption is configured. Private VPS, Team Self-Hosted, and
Koed-managed cloud deployments should configure envelope encryption for
human-readable Memory and evidence payloads; queryable vectors still remain
sensitive trusted-boundary data. Protect the database and backups with private
networking, least-privilege credentials, encrypted storage, and restricted
administrator access.

Only `/health` and `/ready` are intended for unauthenticated infrastructure probes. They return coarse status and should not be used as operator diagnostics. `/v1/capabilities` is also unauthenticated, but it is a client discovery contract rather than a health check: clients can use it to detect the positive capabilities registered by the current backend, and should treat missing capabilities as unavailable. `status --json` and `doctor --json` use readiness gates for Postgres reachability/version, migrations, pgvector, work queue backend, Embedding Service model/dimensions, and registered upstream capability-cache state before reporting healthy; doctor output gives repair actions such as running migrations, enabling pgvector, fixing dependency URLs, refreshing upstream capabilities, or correcting model/runtime mismatch. If startup times out, the supervisor lists the required blocking checks by component and state. Use those names with `/ready` for coarse dependency readiness and `koed status --json` for detailed remediation; non-blocking AI Client diagnostics are omitted from the timeout reason. Registered upstream backends are local edge metadata only: capability caches and route-policy state live under `KOED_HOME/config/upstream-backends.json`, while reusable upstream/device credentials must stay out of ordinary config. Detailed status endpoints such as `/health/details`, `/self-host/diagnostics`, and the authenticated view of `/self-host/status` should remain behind normal API authentication. Koed Desktop packaging/signing remains tracked separately from this local runtime path.

The local MCP readiness check verifies both Local AI Runtime capabilities and
authenticated Personal Memory access. The full MCP access diagnostic also
queries the Memory Graph for the pending LCM Summary count.

### Desktop collaboration startup recovery

Once the local API and database are healthy, Desktop retries a retryable initial
collaboration load failure using its existing bounded startup recovery. A stale
saved verification result or optional setup check does not suppress that retry.
Setup status still controls onboarding. Permission denials remain nonretryable;
normal backend authorization and enrollment checks apply to every request.

## CLI help navigation

Run `koed --version` or `koed -V` to print the installed Server version.
The value comes from `@koed-labs/server/package.json`, which Changesets versions with the Koed product release.
In a source checkout, use `pnpm koed --version`.
Subcommand flags keep their own meaning. For example, `components install --version <version>` selects the component version.

Run `koed --help` to list public commands and command groups.
Each public command group provides help at its own level.
For example, run `koed runtime --help`, `koed runtime install --help`, or `koed models install --help`.
Installation requires an explicit `--dependency-mode bundled-local` for runtime commands.
Run `koed setup codex --help` for Codex-specific flags or `koed upstream enroll --help` for enrollment operations.
For advanced recovery guidance, run `koed personal-sync --help --advanced`.
