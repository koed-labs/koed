# Controlled Benchmark Runtime

This image packages the benchmark runners, production Embedding Service, and
pinned native Codex, Claude, and llama.cpp executables. It does not contain model
weights, credentials, task workspaces, repository metadata, global instructions,
plugins, or host dependency directories. External benchmark task images and their
official verifiers remain separate and unchanged.

The repository's canonical guidance is packaged separately at
`/opt/koed/evals/prompts/codex-global-agent-guidance.md` as an explicit experimental
condition input. It is not installed in native HOME/global instruction locations
and is not automatically loaded into model context. Its actual bytes are bound
by the same staging, context, and deployed artifact hashes.

`context.mjs` accepts a private JSON file with `repository`, a new absolute
`output` directory, public executable paths `codex`, `codeModeHost`, `claude`, `bwrap`, and
`llamaArchive` plus its measured `llamaArchiveSha256`. It copies only tracked,
allowlisted runtime sources and explicit prompt bodies. Symlinks and unexpected
asset hashes fail closed. Source package `files` lists are normalized in staging
so deployment contains compiled production code rather than repository documents.
Run `node --test packages/evals/runtime/context.test.mjs` for offline curation tests.
The staged TypeScript reference and base-configuration closure is validated before
building. It includes the MCP Server's public `@koed-labs/server` dependency and
its checked-in runtime catalog modules, without running component provisioning or
release packaging.

`build.mjs <private-input.json>` adds a simple ownership `label` to that input,
builds the payload, extracts its actual file manifest from a never-started owned
container, and adds hash labels in a cached label-only final stage. It verifies
the final image has exactly the same filesystem layers before writing the runtime
manifest. The default requires clean committed source and stable source/build
fingerprints. Explicit `allowDirty: true` emits only
`runtime-manifest.candidate.json`, never the canonical manifest filename.
Every output directory is new, privately owned, and cannot traverse symlinks.

`smoke.mjs <private-input.json>` accepts `manifestPath` and a new receipt `output`.
It checks native versions/help and production imports in sequential, network-none,
credential-free disposable containers with the constraints below. Optional exact
`modelPath` and `referenceTokenizer` pins compare real GGUF token IDs against the
previous b9850 tokenizer, without model inference. A smoke receipt is not provider
authentication or benchmark readiness evidence.

The official Node 24.15.0 glibc base is pinned by Linux amd64 manifest digest,
matching the public server dependency's supported Node range. A rerun using this
runtime must disclose the Node platform change from earlier Node 22 baselines;
it is not a pure prompt-only comparison. llama.cpp
uses commit `4f31eedb0ccf546b7e8d6bb243b170f12522f54d` (b9850); the supplied source
archive is SHA-256 checked again inside the build. Its CPU executables are built
with bundled GGML, without host Homebrew libraries. Build dependencies come from
the dated Debian snapshot. Production JavaScript dependencies use the frozen
workspace lockfile. Native binaries and the deployed dependency closure are
recorded in `/opt/koed/runtime-files.json`; its hash is the runtime artifact digest,
distinct from host source and compiled-output fingerprints.

Paths in the final image:

- `/opt/koed/evals/dist` for benchmark entry points.
- `/opt/koed/embedding-service/dist/index.js` for the production Embedding Service.
- `/usr/local/bin/{codex,codex-code-mode-host,claude,llama-tokenize,llama-server}`.

Measured containers must select the attested immutable image ID. The common
job launcher uses the non-root Operator's UID and GID so that private bind
mounts remain accessible without widening permissions. This requires a Docker
host with matching file ownership. Keep a read-only root and private writable
tmpfs HOME, drop capabilities,
set no-new-privileges and bounded PID/CPU/memory/time limits, and carry ownership
labels. Never mount the Docker socket, host HOME, broad repository parent, global
instructions, plugins, or host configuration. Mount exact fixtures and model files
read-only, outputs in a task-owned directory, and only the authorized narrow
benchmark-owned subscription grant. No credentials belong in image build arguments,
contexts, labels, or manifests. A Codex grant must be obtained through an independent
native login, not copied from the User's primary authority. Its exact authority file
may be narrowly mounted writable to persist native refresh, with a full-process
exclusive lease per grant. Never fork refresh-token snapshots into role homes or
write back to the User's primary authority. Other HOME state remains ephemeral.

An offline candidate built from a dirty working tree is functionality evidence
only. Canonical measured plans require a clean committed source freeze, a rebuilt
image, verified binary hashes, host source/build fingerprints, and the strict
`koed-benchmark-container-runtime-v1` manifest. Historical host pilots are not
retrospectively converted into clean-container measurements.

## Native Sandbox Companion And Readiness

Every new build requires the public bubblewrap companion from the same pinned
Codex `rust-v0.163.0` release. `bwrap` is an exact regular-file input, not a host
package lookup or a mutable version selector. The approved release archive is
`https://github.com/openai/codex/releases/download/rust-v0.163.0/bwrap-x86_64-unknown-linux-musl.tar.gz`,
SHA-256 `bcc196b1d25dc2c2b912dcedf780b562deb0552f3c50648761ced145c3466a23`.
Its extracted executable is SHA-256
`77360cb751ccedc5971391444ac86a8a33c15b04d6b4a6fe45f5d25496e62c4c`.
The image installs it at `/usr/local/bin/bwrap`; the actual file manifest, image
label and runtime manifest bind those bytes and the release/source provenance.
Historical runtime manifests without this optional companion field remain
readable, but they are not sufficient for the new native sandbox smoke.

Version/help checks and JavaScript imports alone do not prove usable native
execution. Smoke now runs a real read-only Codex command, reads a synthetic
fixture, and requires a write to that fixture to be rejected while the outer
container can still write it. The synthetic workspace is a fresh private tmpfs,
not host data. Results retain the actual child exit codes and public diagnostics.
An unavailable namespace is a failed smoke, not a successful write restriction.

Native commands use a Bash `pipefail` adapter with anonymous-pipe stdout and
stderr, matching the pinned Codex shell and local MCP launchers rather than
Node's socket-based child stdio. The receipt labels their merged bytes
`combinedOutput` and keeps launcher diagnostics separate. Smoke requires exact
asynchronous fixture output, ordered asynchronous stdout/stderr markers on FIFO
descriptors, and propagation of an intentional child exit 23 through the pipeline.
It still requires the denied write and the outer writable-fixture control.

Smoke also starts the pinned Codex app-server without credentials and discovers
the actual packaged tool-choice MCP fixture. It preserves that fixture's required
server, modern protocol feature, approval settings and environment. Only
`initialize`, `initialized` and one `mcpServerStatus/list` exchange are sent;
no thread, turn, tool call or provider request is started. Within a bounded
startup deadline the server must advertise its identity and `memory_answer`
query schema with `toolsError: null`. Missing information, discovery errors and
timeouts fail the smoke. Bounded native JSONL and stderr remain in the private
receipt so namespace failures cannot be mistaken for a usable MCP integration.

Smoke retains UID/GID 1000, a read-only root, dropped capabilities,
no-new-privileges, bounded resources and no network or credentials. By default
it uses Docker's unchanged seccomp/AppArmor policies. Merely supplying bubblewrap
does not establish that the outer profile permits its required namespace calls.
Do not change host policy, use privileged containers, select seccomp unconfined,
enable legacy Landlock for a filesystem-restricted policy, or bypass the native
sandbox to make this smoke pass.

A separately reviewed seccomp profile can be supplied explicitly as
`reviewedSeccompProfile: {path, sha256, approvalPath, approvalSha256}` in the
private smoke input. Both files must be exact non-symlink absolute paths with
matching SHA-256 pins. The review document must declare
`schema_version: "koed-runtime-seccomp-review-v1"`, `status: "approved"`, the
exact `imageId` and `profileSha256`, and set `capabilitiesUnchanged`,
`apparmorUnchanged`, `noNewPrivileges` and `readOnlyRoot` to `true`.
The profile must retain default-deny behavior (`SCMP_ACT_ERRNO`). This is an
explicit Operator-approved input, not automatic profile selection or approval;
the receipt records both hashes. Passing this offline check does not authorize
that profile for measured execution, which needs its own reviewed plan binding.

Changing runtime packaging or runtime manifest types requires a new source/build
freeze and updated instruction-dependency identity. Preserve semantic prompt
bytes and retain older setups/results rather than relabelling them current.
