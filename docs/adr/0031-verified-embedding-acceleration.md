# ADR 0031: Verified Embedding Acceleration

> Supersession (14 October 2026): The dedicated reranker and its configuration, runtime, and evaluation arms have been removed. Recall uses semantic vector retrieval; the authorization and embedding decisions below still apply.

Status: Accepted.

> Supersession (4 November 2026): [ADR 0067](0067-independent-linux-native-runtime.md)
> permits an independently versioned CPU core and optional CUDA add-on. The
> combined Linux artifact remains supported during the transition. The
> release installer checks CUDA on the target host.

> Revision (18 December 2026) — New installations on qualified Apple silicon
> Macs default to Swift MLX. Existing GGUF installations stay on GGUF unless
> the Operator opts into a verified migration without re-embedding.
> The current release still uses llama-server. The [MLX candidate](../swift-mlx-qualification.md)
> is undergoing qualification and the migration is not yet implemented.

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

For new installations on qualified Apple silicon Macs, `auto` selects native Swift MLX on Metal
with the pinned Qwen3-Embedding-0.6B 8-bit weights, configuration and tokenizer.
The installer provisions the executable and matching Metal shader library
without requiring Python or a local build. It does not provision llama-server
or GGUF as a standby. Macs outside the qualified OS and hardware range keep
the existing llama-server path. Linux, WSL, Docker and Operator-managed
external services retain their existing runtime choices.

Qualify each MLX release on supported Apple silicon targets with verified
packaging, startup, inference, idle unload and wake, and upgrade and recovery
tests. The macOS 26 prototype alone does not establish compatibility across
Koed's supported macOS range.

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
change visible before switching. The migration rules below also apply to an
explicit CPU request when it changes the model.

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

Changing acceleration with the same embedding contract preserves compatible
vectors. Switching from GGUF to MLX changes artifact and tokenizer identity.
Keep both identities distinct even when local retrieval can use both.

### Opt-in GGUF to MLX migration

Upgrades, repairs and `auto` preserve the installed engine. Desktop and the
headless installer use the same migration plan. On a qualified Mac, offer
**Keep GGUF** by default and require an explicit **Switch to MLX** confirmation
or equivalent headless opt-in. Show the download size and explain that stored
memories are preserved. Desktop highlights faster processing and the lack of
a switch back to GGUF in Settings. The CLI and technical documentation explain
that MLX handles new memories and searches and that rankings may vary.
Keep managed settings read-only and explain any eligibility failure.

Allow local retrieval without re-embedding for one versioned, directional
pair. Version 1 covers only the following Qwen3-Embedding-0.6B artifacts from
the [staged comparison](../../benchmarks/embedding-service/mlx/m2-staged-results.json).

| Role                                                             | Model key             | SHA-256                                                            |
| ---------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------ |
| Stored GGUF Q8_0 with embedded tokenizer                         | `qwen3-0.6b`          | `06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439` |
| Swift MLX 8-bit checkpoint including configuration and tokenizer | `qwen3-0.6b-mlx-8bit` | `6d23a30d0397710cf9cd3ee1b087ffd5b7dcd58630e4fdba372152a79a5a2d29` |

Verify source provenance for the entire affected index and the pinned target
checkpoint. Require the tested tokenizer revisions, query and document
transforms, chunking, EOS handling, last-token pooling, 1,024 dimensions,
L2 normalization, serialization generation and processing epoch. Unknown,
custom or mismatched contracts stay on GGUF. Matching dimensions alone
never qualify a pair.

1. After confirmation, stage and verify the MLX bundle and run a real Metal
   inference while retaining the working GGUF installation. Drain in-flight
   work and recheck the selection, index and policy before activation.
2. Commit the runtime selection and the versioned local retrieval rule together.
   Cancellation, interruption or failure before commit leaves GGUF active.
   Resume pending work under the selected contract without duplicating completed work.
3. Use MLX for new embeddings and queries. Search authorized GGUF and MLX
   rows together, applying scope and access checks before scoring and returning
   each logical result once. Preserve existing vector bytes, provenance and
   work ownership. Do not relabel, rebuild or queue old rows for re-embedding.

This exception is local to the migrated installation. Preserve the exact
contract checks for Personal Device Sync, import, replication and semantic
work claims in ADRs 0020, 0021, 0026 and 0051. A reverse switch after MLX
writes requires separate qualification or an explicit rebuild. Never switch
back automatically.

In the staged fixture, MLX queries matched all 12 first results against both
the GGUF and mixed indexes. Top-five overlap was 60/60 and 59/60 respectively.
This small sample supports the specific pair and shows why rankings can change.
Require [migration qualification](../swift-mlx-qualification.md#migration-qualification)
before enabling the offer in a release.

### Packaging

The macOS release catalog retains a CPU-capable GGUF core. A separately
pinned MLX core can list the Apple chip and Darwin version pairs that passed
qualification for that build. Both cores carry the same PostgreSQL and
pgvector versions. A new installation obtains only its selected core.
Removing a pair from the list withdraws the default for future installations.
Keep the trusted MLX pin for updates to existing MLX homes.

The native selection receipt identifies the runtime and the model bundle.
Each MLX start verifies the checkpoint, including the tokenizer. The
Embedding Service owns scheduling, chunking and priority. Its child accepts
authenticated loopback requests, loads the verified weights locally and
runs a Metal inference before reporting readiness. Idle unload terminates
only this child. Status and capacity checks do not wake it.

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
