# ADR 0031: Verified Embedding Acceleration

> Supersession (14 October 2026): The dedicated reranker and its configuration, runtime, and evaluation arms have been removed. Recall uses semantic vector retrieval; the authorization and embedding decisions below still apply.

Status: Accepted.

> Revision (21 December 2026) — Paired Mac builds offer local switches
> in both directions without a chip or OS patch allowlist. The default
> for fresh installations remains independent of switching.

> Supersession (4 November 2026): [ADR 0067](0067-independent-linux-native-runtime.md)
> permits an independently versioned CPU core and optional CUDA add-on. The
> combined Linux artifact remains supported during the transition. The
> release installer checks CUDA on the target host.

> Revision (18 December 2026) — [ADR 0071](0071-embedding-space-compatibility.md)
> replaces the one-way migration model with a runtime preference for qualified
> embedding spaces. The [current candidate](../swift-mlx-qualification.md)
> implements a narrower local switch.

Related decisions:

- [0005 Bundled Local Runtime Asset Provisioning](./0005-bundled-local-runtime-asset-provisioning.md)
- [0020 Portable Personal Derived Artifact Replication](./0020-portable-personal-derived-artifact-replication.md)
- [0021 Portable Semantic Work Ownership](./0021-portable-semantic-work-ownership.md)
- [0026 Pre-launch Schema Reset and Processing Epochs](./0026-pre-launch-schema-reset-and-processing-epochs.md)
- [0027 Embedding Capacity Calibration And Telemetry](./0027-embedding-capacity-telemetry.md)
- [0051 Personal Semantic Work Is Computed Once And Replicated](./0051-single-personal-semantic-computation.md)

## Context

Koed currently supervises `llama-server` for embedding. The service formerly
launched every model with zero GPU layers while accepting an independent
backend-class label. That could report CUDA or Metal capacity without using the
accelerator. It also prevented the bundled runtime from taking advantage of
supported local hardware.

Apple silicon shares physical memory between CPU and GPU. Switching to CPU
can avoid a Metal-specific failure, but it does not provide a separate pool
of RAM. Keeping a second inference engine and model installed solely for
automatic fallback would add about 640 MB of GGUF weights alone.

In the [staged M2 benchmark](../swift-mlx-qualification.md#staged-metal-comparison), native
Swift MLX processed 1,505 input tokens/s in four-document batches versus
1,066 for llama-server Metal. Median single-query embedding took 40.5 ms
versus 35.6 ms. We accept that measured latency cost for higher ingestion
throughput. The short run on one Mac leaves wider hardware qualification open.

## Decision

### Runtime selection and acceleration

The shared `koed-server` installer selects one embedding runtime and its
verified model for both Desktop and headless bundled-local installations.
The Embedding Service retains its scheduling, chunking and HTTP contracts.
Runtime selection is separate from the acceleration policy (`auto`, `cpu`,
`metal` or `cuda`). The default policy is `auto`.

### Capability-based selection on a fresh Mac

An exact chip and Darwin allowlist requires new approvals for routine OS
patches and new chips, even when the same verified runtime works. Instead,
qualify the signed release on representative Macs, including the macOS 26
deployment floor. Require package verification, startup, inference, idle unload
and wake, upgrade, repair and recovery checks for both Desktop and standalone
delivery. A development rehearsal alone cannot qualify a release for publication.

On a fresh bundled-local installation, automatic or Metal processing can
select Swift MLX only when the reviewed release enables it. The installer
requires a native arm64 macOS process and macOS 26 or later (Darwin 25+).
It checks release exclusions and asks Metal for a default device and a
command queue before offering MLX. A blocked or inconclusive probe leaves
the usual GGUF path available. A new chip or OS patch needs no new entry.

The initial choice is provisional. The installer stages only the selected
core. For MLX it verifies the pinned executable, matching Metal library and
Qwen3-Embedding-0.6B 8-bit weights, configuration and tokenizer. It checks
device discovery and runs two local inputs through the staged Swift server.
Only successful Metal inference and a final eligibility check allow activation.
A failed check after staging stops setup with no selection change. Users can
retry or explicitly choose CPU. No standby GGUF download is required.

The trade-off is a larger first installation step and the possibility of a
new platform regression. The release can exclude affected hosts while
preserving the default elsewhere. Existing homes retain their recorded
runtime. Existing data, explicit CPU processing, custom model or executable
overrides, and Operator-managed external services stay on their established
paths. Linux, WSL and Docker retain their existing choices. Fresh eligibility
does not authorize a switch, mixed Recall, work reuse or import under
[ADR 0071](0071-embedding-space-compatibility.md).

Desktop persists one bounded local inference preference: `auto` enables
compatible acceleration and `cpu` disables it. Service-specific Operator
environment settings remain authoritative and make the Desktop preference
read-only. The preference is deliberately reusable by other local inference
services, but each service retains its own provider implementation and resource
policy.

The Privacy Filter consumes this product preference through its native ONNX
providers while retaining an independent service override. It uses CUDA on
supported Linux x64 hosts, Core ML on macOS, and DirectML on Windows. Provider
activation remains subject to its classifier-parity, calibration, and
fail-closed privacy boundary; Embedding Service device discovery is not treated
as proof that a Privacy provider loaded successfully.

### Failure handling

When MLX fails, Koed does not automatically switch to CPU, install another
runtime or change model artifacts. The supervisor may restart MLX after a
recoverable failure. Persistent failures appear in diagnostics.

An explicit `cpu` selection uses the verified llama-server CPU path until
MLX CPU execution is qualified. Switching from MLX to that path may require
installing llama-server and the GGUF model. The installer must make that
change visible before switching. The same coverage checks apply whenever
a CPU request changes the model artifact.

For llama-server, `auto` prefers Metal on Apple silicon and CUDA on Linux or
WSL when the binary reports a compatible device. Otherwise it uses CPU and
records a bounded fallback reason. A GPU startup failure in `auto` may retry
once on CPU. Across both runtimes, explicit `metal` or `cuda` modes fail
closed when discovery or startup fails.

### Execution and compatibility

Accelerated llama-server processes receive an explicit device, full model
offload and disabled automatic fit. Koed does not silently reduce context, batch, parallelism, or
GPU layers to make a process start. Resource settings remain Operator-visible
configuration.

Accelerated embedding runtimes unload model memory after five idle minutes
by default and reload transparently on the next request. The request boundary
stays available. llama-server uses its native sleep policy. A delay of `0`
disables idle unloading.
CPU processes omit the sleep policy. Authenticated health and capacity identity
report the configured effective delay, but Koed does not infer or claim live
residency without an authoritative runtime signal.

A manually invoked benchmark compares CPU with Metal or CUDA through the same
production Embedding Service, pinned model, dimensions, normalization, and
chunking path. It uses deterministic synthetic Memory Event-sized inputs and
measures process cold start, first request, accelerated idle wake, warm p50/p95
latency and token throughput, process-tree RAM, available VRAM telemetry, and
CPU/GPU cosine agreement. Reports omit vectors and source text. Routine CI tests
the harness contract but does not run hardware measurements.

The resolved process state is authoritative. Capacity identity distinguishes
MLX Metal from llama-server Metal and includes the runtime version, backend,
applicable execution settings, non-reversible device identifier hash and
accelerator listing fingerprint where available. Public health reports only
the bounded backend description. Raw device descriptions remain inside the
authenticated capacity boundary.

### Switching local runtimes

The installed runtime selects how this device embeds queries and performs
new local work it owns. [ADR 0071](0071-embedding-space-compatibility.md)
determines which existing vectors it can search and which completed work
it can reuse. A single installation can search vectors from several
producers while running one local engine. Changing that engine does not
transfer work authority or enable hosted processing.

Upgrades, repairs and unattended setup preserve the installed engine.
Desktop and the headless installer use the same plan for an explicit change
in either qualified direction, including a return to GGUF after MLX writes.

1. Check the target runtime, hardware, policy, free space and required
   downloads. Check that the new query producer covers all currently
   searchable embeddings, including legacy GGUF and accepted replicas.
   If coverage would shrink, explain why and keep the working selection.
2. Show the download size and request confirmation. Stage and verify the
   target model and runtime, then run real inference on the requested
   backend. Keep the existing installation usable until activation.
3. Drain in-flight work and recheck the plan against the current index,
   permissions, claims and policy. Activate the runtime and compatible
   retrieval policy together. Cancellation or failure before activation
   preserves the old selection. Restart must recover a consistent pair.
4. Resume pending work under its existing ownership rules. Preserve stored
   vectors, their provenance and completed work. Switching engines alone
   never queues a rebuild. A later switch back must pass the same checks
   against any vectors added since the last switch.

### Opt-in GGUF to MLX migration

On native Apple silicon with macOS 26 or later, the CLI, Desktop
onboarding and Settings offer a [reviewed switch](../running-koed.md#review-a-switch-between-gguf-and-mlx)
between the paired GGUF and MLX cores. The selected core must match the
source recipe. The destination must support both Recall and completed work
for the pinned contracts. Desktop offers Metal destinations when Metal is
available. An MLX installation can also request GGUF on CPU without Metal.
Managed settings remain read-only. The earlier one-way migration and
the direct CPU install for an empty home remain separate paths.

The switch binds one local database and its verified sources to the
[pinned Qwen3 pair](0071-embedding-space-compatibility.md#initial-candidates).
Every active row must pass review. The [legacy GGUF rule](0071-embedding-space-compatibility.md#existing-gguf-embeddings)
allows local reuse when only the processing contract is missing.
The receipt permits local queries over verified rows from both
engines and preserves completed work.
It grants no permission to import, replicate or claim work across runtimes.

[Qualify this switch](../swift-mlx-qualification.md#migration-qualification)
separately from a fresh install. Wider support requires the evidence in
[ADR 0071](0071-embedding-space-compatibility.md#qualification-and-withdrawal).
Test each direction separately. Local switches do not establish legacy,
sync or CUDA support.

### Packaging

Every new macOS release requires both Swift MLX and a CPU-capable GGUF
core. Both carry the same PostgreSQL and pgvector versions. The assembler
embeds the [reviewed policy](../../config/mlx-fresh-install.json) as
`macos.mlx.freshInstall`. The next release enables MLX by default on
eligible fresh Macs. Missing or disabled policy keeps the GGUF default.
Each exclusion names a CPU model, a Darwin version or both. All specified
fields must match. An empty exclusion list blocks no hosts.

To withdraw the default, disable the policy in a subsequent release and
retain the MLX pin for existing homes. The earlier `qualifiedHosts` entries
apply only to explicitly approved one-way migration. Standard builds omit
`macos.mlx.switches`. If a restricted catalog supplies this list, only the
listed combinations can switch. An explicit empty list disables switching.

The native selection receipt identifies the runtime and the model bundle.
Each MLX start verifies the checkpoint, including the tokenizer. The
Embedding Service owns scheduling, chunking and priority. It creates a private
Unix socket directory and a new access token for each Swift child. The
child accepts authenticated requests only on that socket. It loads the
verified weights locally and runs a Metal inference before reporting
readiness. Idle unload terminates only this child. Status and capacity checks do not wake it.

ADR 0067 governs the independent Linux CPU core and optional CUDA add-on.
The original combined Linux x64 artifact still requires both variants built
from the same pinned llama.cpp source. Its CUDA payload uses CUDA Toolkit 12.4
and requires NVIDIA Linux driver 550.54.14 or newer. A launcher selects
the verified payload without changing the established
`KOED_HOME/runtime/llama.cpp/llama-server` path. Docker keeps its CPU starter and
provides a separate, digest-pinned CUDA override requiring the NVIDIA Container
Toolkit.

Git stores the pinned source recipe, upstream checksums, build scripts, and
validation policy, not generated native binaries. A trusted default-branch
workflow cold-builds the Linux CUDA payload only when its content-addressed
recipe key is absent, validates it before cache publication, and preserves the
completed runtime tree. Normal pull-request CI skips that work unless explicitly
requested. Release jobs require the validated cache, repackage it with the
product version, generate a SHA-256 sidecar and provenance manifest, and publish
the immutable archive as a GitHub Release asset. They fail rather than silently
performing a long cold build when the expected cache is missing.
Explicit pull-request proof runs may save a branch-scoped cache for repeat
validation, but that cache is not release-authoritative and cannot replace the
default-branch cache.

The CUDA payload bundles redistributable CUDA runtime libraries. `libcuda.so.1`
is supplied by the installed NVIDIA host driver and must remain external.
Artifact validation permits that exact unresolved dependency only inside the
CUDA payload and rejects every other unresolved loader dependency.

## Consequences

- Accelerator selection is derived from executable capability and successful
  startup rather than configuration claims.
- Capacity profiles distinguish runtimes and devices. Vector reuse depends on
  the embedding contract.
- MLX installations avoid a second model download by default. A persistent
  Metal failure can interrupt embedding until recovery or an explicit runtime
  change. Any permitted llama-server fallback remains observable.
- Idle local accelerators release model memory without restarting Koed, at the
  cost of a measured reload delay on the next request.
- CUDA release artifacts are larger because required redistributable runtime
  libraries travel with the native payload.
- A changed source revision, CUDA version, or payload-producing build script
  invalidates the Linux runtime cache and incurs one trusted cold build before
  release. Validation-policy changes reuse but fully revalidate that immutable
  payload.
- Apple Metal release validation requires Apple Silicon hardware. Non-macOS CI
  can validate policy and manifest contracts but cannot claim hardware proof.

## Non-Goals

- Dynamic GPU provisioning, autoscaling, or multi-tenant GPU scheduling.
- Silent resource tuning in response to memory pressure.
- Treating acceleration changes as embedding epochs.
- Apple Intel, Windows-native CUDA, ROCm, Vulkan, or other accelerator backends.
