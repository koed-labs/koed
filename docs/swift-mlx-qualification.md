# Swift MLX candidate qualification

[ADR 0031](adr/0031-verified-embedding-acceleration.md) defines the rollout.
The candidate uses the existing release provider. The published catalog keeps
the current default until signed Desktop and standalone builds pass on the
specific host and OS combination. The current precompiled shaders target
Apple silicon on macOS 26. Earlier macOS releases remain outside this candidate.

## Build a local candidate

Use a dedicated, absolute build directory and a trusted macOS runtime input
that contains the pinned PostgreSQL 17, pgvector and OpenSSL assets and
provenance. Supply the three pinned files under `$MLX_BENCH_DIR/model` as
described in the [benchmark guide](../benchmarks/embedding-service/mlx/README.md).
Use fresh output directories for each build.

```bash
pnpm source-runtime:prepare
scripts/native-runtime/build-swift-mlx.sh "$MLX_BENCH_DIR"
node benchmarks/embedding-service/mlx/native-smoke.mjs
node scripts/native-runtime/assemble-macos-mlx.mjs \
  --build-dir "$MLX_BENCH_DIR" --postgres-source "$POSTGRES_SOURCE" \
  --out-dir "$MLX_BENCH_DIR/assembled" --version "$NATIVE_VERSION"
stage=scripts/native-runtime/stage-macos-core.mjs
input="$MLX_BENCH_DIR/assembled"
inventory=$(node "$stage" --source-dir "$input" --inspect-inventory)
export MLX_STAGE_DIR="$MLX_BENCH_DIR/staged"
node "$stage" --source-dir "$input" --version "$NATIVE_VERSION" \
  --frozen-inventory-sha256 "$inventory" --out-dir "$MLX_STAGE_DIR"
node benchmarks/embedding-service/mlx/installer-smoke.mjs
```

Export `MLX_BENCH_DIR` before running the commands. Use Node.js 24 and the
pinned Apple Swift 6.4 compiler with the macOS 27.0 SDK. The builder maps
native diagnostic paths to stable prefixes and rejects an executable that
still contains the local work or source directory. Keep the generated
`swift-build.json` beside the build tree until assembly. The assembler
checks the source and recipe digests, locked dependencies, toolchain and
SDK against the build record and verifies both output files. Rebuild if
any inputs changed. This local record detects stale files and is not a
release signature.

The local build uses an ad-hoc signature. The inventory comparison detects
changes between assembly and staging. Release acceptance requires independently
approved inventory evidence, a reviewed release pin, signing and notarization.

The installer check creates a temporary Koed home, separate device proof
directory and local ports. A test fixture supplies the candidate catalog
and serves the frozen archive and checkpoint from disk to the normal CLI.
Archive and model verification stay enabled. Check first launch, ingestion,
Recall, shutdown and offline restart. Keep these tests separate from a timed
comparison. Coordinate a pause in competing GPU work before measuring throughput.

## Exercise local packaged candidates

Use Node.js 24, the workspace Electron version and fresh output directories.
Set `GGUF_STAGE_DIR` to a trusted macOS GGUF core staged with the same
PostgreSQL and pgvector versions. Use an MLX runtime version at least as
new as the GGUF runtime for the paired catalog. Keep `MLX_STAGE_DIR` and
`MLX_BENCH_DIR` from the build above. Leave the source-only CPU, upgrade,
recovery and Desktop test flags unset.

```sh
bench=benchmarks/embedding-service/mlx
export MLX_COMPONENT_DIR="$MLX_BENCH_DIR/macos-components"
node scripts/build-koed-component-release.mjs --out-dir "$MLX_COMPONENT_DIR" --json
cli=$(node "$bench/package-fixture.mjs") || exit 1
MLX_PACKAGE_CLI="$cli" node "$bench/installer-smoke.mjs"
node "$bench/electron-smoke.mjs"
node "$bench/native-smoke.mjs" --staged
node "$bench/run.mjs" --swift --staged
```

The npm fixture invokes the public package builder in an isolated directory.
It compiles a test-only host entry and the real local macOS component hashes
into the CLI, then unpacks the tarball. The other platform entries are inert
and there is no Linux runtime pin. Never publish this fixture. The smoke
test uses the unpacked `bin/koed.js` for component admission, runtime and
model installation, validation, setup and the service lifecycle.

The Desktop fixture stages Base with the legacy native assets, embeds the
same experimental Mac selection, and generates a local Desktop inventory.
It runs Electron in Node mode and talks to the verified supervisor over the
private management and status channels. It does not exercise the graphical
installer or the signed app. Both fixtures serve download bytes locally,
keep normal integrity checks enabled and use the API Token from the isolated
setup. The ordinary catalog and the Operator’s home stay untouched.

The staged comparison verifies the staged service tree and both native core
inventories and compares local archive and manifest hashes with the candidate
reports. It loads the shipped Embedding Service code and uses those native
executables. See the [benchmark guide](../benchmarks/embedding-service/mlx/README.md)
for prerequisites and the separate coordinated timing run.

## Evidence required for rollout

- Record the source revisions, compiler and SDK, deployment target, shader and
  archive hashes, third-party license review and independent inventory digest.
  Verify loader paths and signatures on a clean machine without build tools.
- Check both installers, download sizes, repair, interrupted activation and
  rollback. Verify same-runtime retry, idle memory release and one wake for
  concurrent requests. Verify the existing GGUF path after an upgrade.
- Record cold and warm latency, batch throughput, memory and retrieval agreement
  under the [comparison protocol](../benchmarks/embedding-service/mlx/README.md).
  Keep private inputs and raw vectors out of reports.
- Treat model keys, artifact hashes, tokenizer and processing contracts as
  compatibility boundaries. The GGUF and MLX checkpoints have separate keys.
  Similar results alone never authorize mixing or relabelling stored vectors.

## Local candidate checks

The development target is a 16 GiB Apple M2 on macOS 26.6.2. The comparison
uses llama-server 10514 (7221e24f5), four threads and a 512-token microbatch,
Swift MLX 0.33.0, MLXEmbedders 3.33.0, and the
[pinned checkpoint](../packages/shared/src/embedding-runtime.ts).
Use 40 document rows, 12 queries, five tokenizer edge cases and one long
chunking case. Check all 58 token sequences and round trips, exact chunk
boundaries, a minimum paired cosine of 0.99 and a minimum batch versus
single cosine of 0.9999. Require all first results to match, at least 95%
top-five overlap and no loss on labelled hits or mean reciprocal rank.

For local screening, look for more batch input tokens per second in both
launch orders and pooled query p95 below twice the GGUF baseline. Check
that child RSS after the workloads stays below the baseline and the child
exits during idle. Child RSS omits some unified memory costs. These are
development thresholds. A single two-minute comparison cannot establish
sustained performance or qualify a release.

With Koed stopped, `koed runtime validate --json` on macOS checks the
admitted release selection and installed model. Swift MLX runs a two-input
Metal probe. For GGUF, the probe uses a private socket, checks three
1,024-dimensional outputs and requires full Metal offload or, with an
explicit CPU policy, zero offload. Automatic GGUF validation checks Metal
even if ordinary startup could fall back to CPU. Validation never downloads
assets or changes the selection. The Linux validator still requires a
trusted staged runtime root.

## Migration qualification

The current installer preserves existing GGUF installations. Qualify the
[opt-in migration](adr/0031-verified-embedding-acceleration.md#opt-in-gguf-to-mlx-migration)
separately from fresh installs, on both Desktop and headless packages.

Leave the migration field absent until these checks pass. Approval is specific
to a paired release catalog. The host entry under `macos.mlx.qualifiedHosts`
must include a `migration` object whose `sourceRecipeId` matches the GGUF
core recipe and whose `rule` matches the compiled `localMlxRule` digest.
The rule binds the tested GGUF processing epoch and MLX checkpoint. Changing
either requires fresh qualification. Never backfill the epoch from a model
name, dimensions or a sample of matching results.

Use the [stopped installation procedure](running-koed.md#switch-an-existing-local-gguf-index-to-mlx)
with a disposable database containing verified local GGUF writes. Exercise
the same checks with the model cached and with the model absent.

- Confirm that upgrades and unattended setup keep GGUF. Reject unverified
  source rows, changed pins, stale plans and incompatible Operator settings.
- Check cancellation, failed Metal inference and interruption across activation.
  After restart, the selected runtime and retrieval rule must agree.
- Compare vector fingerprints and provenance before and after migration.
  Verify zero re-embedding of unchanged rows, then add MLX rows and repeat
  the retrieval checks above on both the original and mixed indexes.
- Verify access boundaries, deduplication, pending work and offline restart.
  Confirm that sync and import still reject incompatible artifacts and that
  switching back after MLX writes cannot silently hide memories.

## Apple M2 development evidence

The first clean builds on 18 December 2026 had different digests because
the executable included local C++ source paths and linker debug maps.
The revised build maps the diagnostic paths and strips the debug map from
the installed copy. The locally staged 1.9.0 candidate uses recipe
`3ef540891474d750cdb6f21f0cf617cef2a75753c2220accd352c34fd4118b6a`.

| Local artifact   |       Bytes | SHA-256                                                            |
| ---------------- | ----------: | ------------------------------------------------------------------ |
| Archive          | 110,195,332 | `956053a0559c7c304090349cc433aa4f3504dee88a1d0f05c07f84e92b82a6f9` |
| Swift executable |  40,773,536 | `c5f0f8d87344bdfe1400142e49f743669e6d34196352f12d070d70a898d88010` |
| Metal library    | 228,698,048 | `da8b40573bcb7d8520861208958edce7d5a7b69cbcb10691c5ceaaa5d7d43e2c` |

The archive expands to 325,392,125 bytes. The following notices travel
with the native runtime in `third-party-licenses/`.

| Input                                                                        | License and attribution evidence                                                                                                                                                                                       |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MLX, MLX C, MLX Swift, MLX Swift LM                                          | MIT texts. The pinned wheel's MLX and Metal C++ license files match the bundled versions byte for byte.                                                                                                                |
| Metal C++, SwiftNIO, Swift System, Atomics, Collections, Numerics and Syntax | Apache 2.0 texts with upstream exceptions where included. Retain SwiftNIO's NOTICE.                                                                                                                                    |
| fmt, JSON and llhttp                                                         | Upstream MIT texts, including the fmt exception.                                                                                                                                                                       |
| MLX headers and SwiftNIO atomics                                             | [Additional notices](../scripts/native-runtime/swift-mlx-NOTICE.txt) cover small_vector, pocketfft, expm1f and [uSHET cpp_magic](https://github.com/18sg/uSHET/blob/c09e0acafd86720efe42dc15c63e0cc228244c32/LICENSE). |
| PostgreSQL, pgvector and OpenSSL                                             | Existing pinned PostgreSQL and pgvector notices and OpenSSL Apache 2.0 text.                                                                                                                                           |

The [MLX checkpoint](https://huggingface.co/mlx-community/Qwen3-Embedding-0.6B-8bit)
and [original model](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)
cards both list Apache 2.0. Koed downloads the three pinned files separately.
Review attribution and redistribution for the signed payload and checkpoint
before publication. A notice inventory alone does not authorize release.

The release archive verifier accepted this archive and its external manifest
against the local source inventory
`c230c335a4b51bb7c7b3204c8fb774807af4d86606042330789581d6cb607e66`.
It rejected separate substitutions of the executable and shader digests.
This local inventory has no independent release approval.

Before adding the header notices, two clean builds used identical recorded
inputs and passed verification against their own inventories. The second archive
SHA-256 was `a8eb4c4bff90169d0e19d85959bc0088aaa34260487d2da0d630875590a4acc1`.
Neither executable contained the checkout, home or temporary directory
paths. Comparing the Mach-O files showed that only the UUID and ad-hoc
signature differed. Keep both fields in all integrity checks. Freeze the
exact signed payload for release. SwiftPM warned about the deprecated
native build system and remapped module paths in debug information.
The installed runtime excludes the linker debug map.

### Installer and service checks

The initial local candidates used the same Swift and checkpoint sources
before the path and packaging changes. Their results follow. See
[local package results](#local-package-results) for the checks repeated
against the revised archive.

The three checkpoint files totalled 644,576,603 bytes. The isolated
installer verified PostgreSQL 17.6, pgvector 0.8.3, the Swift executable,
shader and checkpoint. A first launch and offline restart both produced
synthetic Recall results and additional indexed rows with the expected
model, dimensions, version, artifact, tokenizer, transformation, pooling
and normalization. A separate one-event test restarted offline and queried the
original event directly. It returned the event first, reported a vector hit
and preserved both the row count and the authenticated capacity identity.
The same check passed after an explicit CPU transition in a stopped,
uninitialized home. The active CPU backend and saved preference survived
restart.

The Swift child used 736 MiB RSS before a shortened idle timeout, exited
during idle and used 735 MiB after a concurrent query and tokenization
woke one replacement. Wake took 1.93 seconds including checkpoint verification.
A second wake took 3.02 seconds. Both queries agreed with their originals
above 0.9999 cosine. A child terminated during a small batch failed that
request visibly. The next query started one replacement on Metal and produced
a matching vector. The queue test occupied the compute worker with tokenizer
requests. Excess work received HTTP 429 while health still responded. After
clients disconnected, a 100,000-character piece round-tripped successfully.
These are development observations under ordinary load.

A controlled worker test used synthetic responses to calibrate a quick MLX
profile, restart without recalibration, then invalidate that profile for
llama-server on the same Metal device. The live installer checks compared the
authenticated capacity identity before and after restart. They did not
measure sustained capacity.

All 58 token ID sequences and round trips matched. Both chunkers produced
the same two chunks. Minimum cosine was 0.99940 for documents, 0.99911
for queries and 0.999997 for MLX batch versus single inference. All six
query/index combinations matched the 12 baseline first results. MLX queries
against GGUF shared 60 of 60 top-five entries. The reverse direction and the
all-MLX index shared 59 of 60. All 11 labelled questions had hits in the
first five with mean reciprocal rank 0.886. The earlier prototype's separate
unlabelled check on 256 stored vectors matched 12 first results and 59 of 60
top-five entries. The production comparison used only synthetic fixtures.

PostgreSQL integration tests used synthetic vectors for both 1,024-dimensional
models. Personal and Team Recall excluded a higher-scoring incompatible vector
before applying a one-result limit. Team score scans also excluded it, and
an unauthorized User received no results. In both directions, Personal Device
Sync retained the Memory Event, recorded the other model’s derivative as
incompatible and stored a matching derivative once across repeated imports.
The same tests passed using Koed 1.7.0’s signed artifact producer and
importer for the GGUF peer and the candidate for MLX. Both ran against
the candidate database schema. This covers artifact interoperability.
Testing two installed apps over the relay remains a release check.

To repeat, use only a disposable database and trusted local release code.
Point `KOED_TEST_PDS_PEER_ROOT` at the older app’s `koed-runtime` directory.
Run the database test below with each model selected. Without the peer
path the test exercises both contracts using the current implementation.

```sh
for model in qwen3-0.6b qwen3-0.6b-mlx-8bit; do
  EMBEDDING_MODEL="$model" pnpm exec vitest run packages/db/tests/repository.test.ts \
    -t 'imports compatible PDS Memory Event'
done
```

To exercise the dual catalog, set `GGUF_STAGE_DIR` to a separately staged
GGUF core with matching PostgreSQL and pgvector versions. Set
`GGUF_FIXTURE_PATH` to the pinned GGUF file. The fixture supplies a test
host entry only inside the disposable CLI. Run the installer check once
with no test mode, then with `MLX_CPU_TEST=switch` and `MLX_CPU_TEST=fresh`.
The switch test confirms the current receipt before the first database start.
The fresh CPU test rejects any attempted MLX download. Both CPU cases
passed on the development M2, including a semantic hit on the original
event after an offline restart. A cold GGUF launcher took 17 seconds to
report its version on first use. The macOS installer allows 45 seconds per
version probe, with cancellation.

The CPU transition tests simulated download cancellation and failure, a
failed inference probe, and a failed preference write. The previous MLX
selection stayed usable on rollback. Reopening the on-disk state on either
side of pointer activation produced MLX with the original preference or
GGUF with CPU. Returning to automatic acceleration preserved GGUF.

Set `MLX_DESKTOP_TEST=1` instead of a CPU mode to install the same release
using Desktop’s source management bridge. This exercises progress reporting,
cancellation, a simulated full disk, activation and the subsequent CLI
model installation and service lifecycle. The test damages the disposable
tokenizer, requires validation and offline startup to reject it and verifies
that reinstalling the bundle preserves the admitted native selection.
The source bridge passed the one-event Recall and offline restart check
with the same pins as headless setup. The repeat using the restaged clean
build also passed after model repair. The final CPU and Desktop tests
checked vector fingerprints and transaction IDs across restart. Packaged
Electron UI and signing checks remain open.

Use `MLX_RECOVERY_TEST=1` alone to exercise a failed wake. In the isolated
home the test shortened the idle interval to two seconds. A fixed delay
proved unreliable while startup work was active. The final test checked
that the Embedding Service was alive and its Swift child had exited before
damaging the installed tokenizer copy. Two interactive requests received
HTTP 503.
Both status and doctor reported the outage and a validation action. One
synthetic event stayed queued after a failed attempt with no vector written.
After stopping the supervisor, validation and startup rejected the
checkpoint. Status and doctor identified the repair command without
claiming an active backend. Reinstalling the model and restarting offline
completed the original job, wrote one vector and returned the event first
in semantic Recall.

Set `MLX_UPGRADE_TEST=1` instead of a CPU or Desktop mode to start with the
GGUF-only catalog and a custom model path. After the first Recall, the fixture
adds the eligible MLX candidate to the catalog and runs the release installer
offline. The existing GGUF selection and path survived, llama-server continued
using Metal, and Recall found the same event. A fingerprint over the stored
vector rows and their PostgreSQL transaction IDs confirmed that no vector
was rewritten. This tests the catalog change with the current launcher.
An upgrade from an older signed launcher still needs release testing.

## Local package results

On the development M2, the Node.js 24.22.1 package and Electron 45.2.3
supervisor each selected MLX, verified Metal, captured one synthetic event
and returned it first in semantic Recall after an offline restart. Neither
installed a standby GGUF model. The Desktop fixture had a legacy launcher in
its resources. It did not activate it. The npm test also compared stored
vector fingerprints and transaction IDs across the restart.

| Local candidate             | SHA-256                                                            |
| --------------------------- | ------------------------------------------------------------------ |
| npm tarball 1.9.0           | `e19675af9824ab2f0f01d9fee21df2c89208a34d34ae2e9ebe8a622aec8128bd` |
| macOS Base archive 1.9.0    | `b535209de4feacc07254d7d74b1cd570a791493b50ed63e56bfb53be3c255118` |
| MLX native archive 1.9.0    | `956053a0559c7c304090349cc433aa4f3504dee88a1d0f05c07f84e92b82a6f9` |
| GGUF native reference 1.7.0 | `4b3db5fdabc6cbd9225d0b903d8b16e60da7f75d4a0dcd6bb63590e7fe975159` |

The package tests and the staged comparison used the same revised
archive. The comparison reproduced all 58 token sequences and round trips,
both chunks, all 12 first
results and 60 of 60 top-five entries for MLX queries over the GGUF index.
GGUF queries over MLX shared 59 of 60 top-five entries. The minimum paired
query cosine was 0.99911. These are fixture results, with distinct semantic
identities still required in production.

The staged service and model contract came from the verified Base tree.
With a one-second idle timeout, the Swift child exited. Concurrent embedding
and tokenization woke one replacement in 1.19 seconds. Child RSS was
736 MiB before idle and 729 MiB after wake. Interrupting a two-input batch
surfaced an error. The next query recovered on Metal and matched the
original above 0.9999 cosine. These are single observations on this Mac.

## Staged Metal comparison

On 18 December 2026 the Apple M2 passed all three local performance checks.
Competing embedding work was paused for the two-minute window. The timed
and retrieval runs matched on all artifact hashes, service settings, host
and fixture identity. The [aggregate results](../benchmarks/embedding-service/mlx/m2-staged-results.json)
include the exact pins, both launch pairs and all six retrieval comparisons.

| Measurement                          | llama-server Metal Q8_0 | Swift MLX Metal 8-bit |
| ------------------------------------ | ----------------------: | --------------------: |
| Four-document input tokens/s, pooled |                   1,066 |                 1,505 |
| Input tokens/s, GGUF then MLX        |                   1,092 |                 1,521 |
| Input tokens/s, MLX then GGUF        |                   1,039 |                 1,489 |
| Four-document batches                |                      90 |                   126 |
| Batch p50 / p95                      |        244.9 / 263.3 ms |      176.6 / 188.5 ms |
| Warm single queries                  |                     622 |                   543 |
| Warm query p50 / p95                 |          35.6 / 39.4 ms |        40.5 / 43.8 ms |
| Process ready, first / second launch |            591 / 501 ms |      1,123 / 1,177 ms |
| First query after readiness          |              54 / 59 ms |            61 / 73 ms |
| Child RSS after workloads            |       1,656 / 1,656 MiB |         736 / 736 MiB |

Swift MLX processed **41.2% more batch input tokens per second** overall.
The lead held in both orders. Warm queries took 4.9 ms longer at the median
and 4.4 ms longer at p95. The p95 ratio of 1.11 was below the 2.0 limit.
Swift took longer to become ready, including the Metal probe. Its child RSS
was lower on both launches and the separate idle check confirmed process exit.
RSS excludes some GPU allocations and cannot establish total memory savings.

The staged runner required full GGUF layer offload on each launch and
verified the supervised Swift child's Metal backend. Each launch cycled the
same inputs through warm query and batch windows of about 11 seconds each.
The [protocol](../benchmarks/embedding-service/mlx/README.md#what-is-measured)
counts input tokens before padding and EOS. These short measurements on one
development Mac support signed release testing. Sustained throughput, other
Macs and the deployment floor remain unverified.

## Release decision

| Environment                                          | Evidence                                                                                                                | Eligible for automatic MLX selection |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Apple M2, 16 GiB, macOS 26.6.2, local candidate      | Local npm and Electron supervisor, Metal comparison, Recall, recovery and upgrade passed. Signed qualification pending. | No                                   |
| Signed Desktop and standalone packages on clean Macs | No qualified combinations yet                                                                                           | No                                   |
| Other Apple silicon chips and OS versions            | Untested                                                                                                                | No                                   |

No eligible targets yet. The local development build has an ad-hoc signature.
The macOS 26 deployment floor, clean-host behavior, sustained performance,
signed Desktop and standalone distribution still require qualification.
A release with an MLX pin must retain the GGUF core and provide separate
reviewed MLX archive, manifest and frozen inventory evidence. Only include
passing chip and Darwin version pairs in `macos.mlx.qualifiedHosts`. To
withdraw automatic selection, publish an empty list while retaining the
reviewed pins for existing installations.
