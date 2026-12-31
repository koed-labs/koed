# Swift MLX candidate qualification

[ADR 0031](adr/0031-verified-embedding-acceleration.md) defines the rollout.
The next stable build includes both Mac cores and defaults to MLX on
eligible fresh installs. Before approving publication, verify signed
Desktop and standalone builds on clean Apple silicon Macs running macOS
26.0 and on representative newer Macs. The precompiled shaders require
macOS 26 or later.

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

Export `MLX_BENCH_DIR` before running the commands. Build `@koed-labs/shared`
for the host kit. Use Node.js 24 and the pinned Apple Swift 6.4 compiler
with the macOS 27.0 SDK. The builder maps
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

## Signed Swift executable and clean Mac check

The builder leaves an ad-hoc executable and its receipt intact. To sign a
local candidate, use a fresh assembly directory and pass the 40-character
fingerprint of a Developer ID Application identity to the assembler. Signing
uses the hardened runtime and an Apple timestamp. It changes the Swift
executable before the asset digest is calculated. The PostgreSQL input must
already have its intended signatures. This step does not sign Desktop,
notarize or publish anything.

```sh
native=scripts/native-runtime
input="$MLX_BENCH_DIR/signed"
node "$native/assemble-macos-mlx.mjs" --build-dir "$MLX_BENCH_DIR" \
  --postgres-source "$POSTGRES_SOURCE" --version "$NATIVE_VERSION" \
  --swift-sign-identity "${DEVELOPER_ID_SHA1:?Select a signing identity}" \
  --out-dir "$input"
stage="$native/stage-macos-core.mjs"
inventory=$(node "$stage" --source-dir "$input" --inspect-inventory) || exit 1
node "$stage" --source-dir "$input" --frozen-inventory-sha256 "$inventory" \
  --write-inventory "$MLX_BENCH_DIR/signed.json"
node "$stage" --source-dir "$input" --version "$NATIVE_VERSION" \
  --frozen-inventory-sha256 "$inventory" --out-dir "$MLX_BENCH_DIR/signed-stage"
node "$native/prepare-mlx-host-check.mjs" --stage "$MLX_BENCH_DIR/signed-stage" \
  --inventory "$MLX_BENCH_DIR/signed.json" --sha256 "$inventory" \
  --out "$MLX_BENCH_DIR/signed-kit"
COPYFILE_DISABLE=1 tar -cf "$MLX_BENCH_DIR/koed-mlx-host-check.tar" \
  -C "$MLX_BENCH_DIR/signed-kit" check-mlx-host.sh pins.json runtime.tar.gz
shasum -a 256 "$MLX_BENCH_DIR/koed-mlx-host-check.tar"
```

This local inventory supports a rehearsal. For release evidence, use the
independently reviewed inventory and digest for the exact signed candidate.
Preparation verifies the archive and its external manifest against that
inventory. The kit carries the archive and test inputs. Supply the three
[checkpoint files](../packages/shared/src/embedding-runtime.ts) separately.

On a clean Apple silicon Mac, verify the kit digest against a trusted copy
before extraction. Use an empty writable directory with a short path for the
private socket. Disconnect the network. Run from that directory using the
stock macOS shell. Keep Gatekeeper enabled and record any launch refusal.

```sh
shasum -a 256 /path/to/koed-mlx-host-check.tar
# Compare the digest before running these commands.
tar -xf /path/to/koed-mlx-host-check.tar
/bin/bash check-mlx-host.sh /path/to/model > result.json
```

The check refuses detected developer tools or a default network route. It
verifies model, archive, manifest, executable and shader digests, code
signature, identifier, hardened runtime and timestamp. It launches the
extracted Swift child in a temporary home with an empty inherited environment,
checks Metal health and compares one retrieval query with its position in a
two-input batch. Require ordered, finite, unit-length 1,024-dimensional
vectors and agreement of at least 0.9999. Only aggregate results and pins
are printed. The check cleans up its private files and child process.

Use `--rehearsal` only for development. It skips the host and network checks
and labels ad-hoc runs separately. Neither rehearsal mode qualifies a host.
The route and developer-tool checks cannot establish that a machine has a
clean OS image. Record its provisioning history separately. Test the 26.0
floor and representative newer Macs before approving publication.

### Local signed candidate on 20 December 2026

The M2 development Mac (Mac14,2, macOS 26.6.2 build 25G83) passed the
rehearsal with the signed Swift executable. Its single and batched query
cosine was 0.999998. The production client also passed authentication, input
limits, idle exit, concurrent wake and recovery from an interrupted batch.
A second run used a separately unpacked kit with outbound IP connections
blocked and read access denied to the build tree, Command Line Tools,
Xcode, Homebrew, project packages and application sources. Both runs
returned the same result. The ordinary offline guard rejected the
development Mac. Changing the expected inventory, archive, manifest,
executable, shader or model digest prevented
the test from running. No clean Mac was available. This candidate has no
notarization, independent inventory approval or release eligibility.

| Signed candidate 1.9.0                        |       Bytes | SHA-256                                                            |
| --------------------------------------------- | ----------: | ------------------------------------------------------------------ |
| Canonical inventory (excluding final newline) |     133,856 | `03501ec0e1bbe2460badfcba974ad12fef945b58c9c35c65b9bb70fcf07e5335` |
| Archive                                       | 110,191,486 | `04365f59d05aa7d0cfd286a6a299b6f6711c4e65d25e3b0a44531fa5921af357` |
| Manifest                                      |     141,815 | `07ee8324a9bcc79af23f6408939ec5f2e7d6d7dd3b2eae060062f53406e1365f` |
| Swift executable                              |  40,773,392 | `6566ffdf655f8434c693ddad7acba7cd94df74280d040f98d5dcf524e189fce5` |
| Metal library                                 | 228,698,048 | `da8b40573bcb7d8520861208958edce7d5a7b69cbcb10691c5ceaaa5d7d43e2c` |

The archive expands to 325,422,519 bytes. The receipt records Swift 6.4,
SDK 27.0 and source digest
`b8a65503745a454f38595e6e01ca38dc6454dfab8d5e71d10c9f44448d10a43f`.
The signed archive recipe is
`ff88d2f7aaa09f3611a1c4b9173ed9e244ea388dcde8e9f656018cf521d21f8d`.

Two fresh builds matched on recorded inputs, provenance, shader, notices
and PostgreSQL payload. The two ad-hoc archives had different SHA-256 values,
`d11767daa45d995b8d534cc05392f6dfb8c2025f7305c8a300db8d19ec01d44a`
and `d040e834f064239c8966e2d901a8542c078a53b74f7d0a2844711dad6be8181a`.
The second build path was seven bytes longer. Besides the UUID and signature,
81 executable bytes differed. Ten immediate values changed by seven, matching
the source path lengths in MLX, MLXNN and NIOEmbedded. Another 61 instructions
swapped references between two slots bound to the same `objc_msgSend` symbol.
Neither executable contained the builder's home, toolchain or temporary
directory paths. Both builds returned the same query and batch agreement.
Preserve the full digest for each exact artifact.

### Distribution review

The [locked Swift packages](../apps/embedding-service/native/mlx/Package.resolved)
include MLX Swift 0.33.0 and MLX Swift LM 3.33.0. The Swift package pins
[MLX C++ 0.32.4](https://github.com/ml-explore/mlx/tree/36969c094354086e15d2a327a9c50feb20b9cf11)
and [MLX C](https://github.com/ml-explore/mlx-c/tree/a26f2d584a14ec619ae8db9a09be03becd47598a).
Assembly verifies both revisions against the locked checkout and records
them in the recipe. The separate [mlx-metal 0.33.0 wheel](https://pypi.org/project/mlx-metal/0.33.0/)
supplies only the shader. Its MLX and Metal C++ license files matched the
bundled texts byte for byte. Qualify these exact inputs together.
Do not infer the C++ revision from the Swift or shader version.

The archive contains 21 license and notice files (141,206 bytes), including
the upstream MLX and MLX Swift acknowledgements and the additional header
attributions. The native inventory records each size and digest. Retain the
[component notices](#apple-m2-development-evidence) with the archive. The
[converted checkpoint](https://huggingface.co/mlx-community/Qwen3-Embedding-0.6B-8bit)
and [original model](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B) list
Apache 2.0. The host kit excludes model weights and tokenizer files.
Before distribution, have the release owner review the exact payload,
[Apache 2.0 redistribution terms](https://www.apache.org/licenses/LICENSE-2.0),
notices and separate checkpoint delivery. No redistribution approval is
recorded by the build or test.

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

Check long inputs that cross a token limit inside a UTF-8 character. The
Embedding Service checks each decoded segment against the original text
before trimming it. When a partial character decodes to U+FFFD, the service
can move up to three tokens into the next segment to finish on a character
boundary. A literal U+FFFD in the input is valid. If the segments cannot
reconstruct the input, the request fails before inference. This preserves
the boundaries of previously lossless inputs and enforces the existing
complete-source requirement for both engines.

Include a multi-chunk LCM Placeholder in switch tests. Check its stored
excerpts as well as the original Memory Events. An earlier write with a
damaged excerpt still fails the stopped-index review. Updating the service
does not repair stored vectors or grant permission to reuse that source.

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

Use the [stopped installation procedure](running-koed.md#earlier-one-way-gguf-to-mlx-switch)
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

## Bidirectional switching

[ADR 0071](adr/0071-embedding-space-compatibility.md) requires independent
approval for Recall, reuse of completed work and import. For a populated
installation the CLI and Desktop share a [stopped-index review](running-koed.md#review-a-switch-between-gguf-and-mlx).
The development candidate and release builds use the same local defaults.
Both offer the paired Mac cores on native Apple silicon with macOS 26
or later. Test both directions with `macos.mlx.switches` omitted and the
compiled Recall and work permissions. An explicit list restricts the CPU,
Darwin release, source and destination recipes, backend and rule revision.
An explicit empty list disables switching. Neither the fresh-install setting
nor a one-way migration approval grants cross-runtime access.

### Checking Desktop and CLI approvals

For schema 2 releases, Desktop checks its packaged Server against the
release checkout’s native catalog before macOS signing and during Linux
AppImage evidence capture. During promotion the verifier reads the final
Mac ZIP and compares the catalog in `app.asar` with the CLI catalog already
checked against `native-runtime-catalog.json` and the frozen native assets.
It also checks that the generated Desktop selector uses the imported catalog
for the running platform and architecture. Inspection never executes code
from the downloaded ZIP. Linux promotion uses the reviewed build evidence.

A local paired-package fixture passed with matching catalogs. Recomputing
the ZIP digest did not admit a missing catalog, a changed fresh-install
policy or exclusion list, an extra MLX-to-GGUF CPU switch, a modified
migration host list or a selector that
bypassed the catalog. An ASAR containing the rebuilt Server also passed with
test approvals for MLX Metal, GGUF Metal and GGUF CPU. Removing only the
return to GGUF Metal caused rejection. These checks detect package drift.
They cannot establish the quality of an approved pairing or replace signed
launch tests.

### Withdrawing a switch rule

A new switch plan binds the full release policy revision. Removing a
destination or changing an unrelated permission invalidates pending consent.
New version 2 receipts bind the direction and exact MLX, GGUF CPU and
GGUF Metal contracts. Startup still requires current Recall and work
permissions for both GGUF backends. An earlier receipt that names an entire
policy remains restricted to that revision. The original version 1
exception retains its existing limits.

On the staged M2, the [withdrawal test](../benchmarks/embedding-service/mlx/README.md#local-switch-smoke-test)
changed a CUDA permission after switching from GGUF to MLX. The MLX
restart retained the local write and a two-chunk signed replica. After a
new MLX write, the test removed a required MLX query permission. Ordinary
admission, automatic repair and stale consent failed. The selection stayed
unchanged. A [new CLI review](running-koed.md#recover-after-a-compatibility-rule-changes)
verified all three sources under the independent GGUF grants before
switching back. A final GGUF write and offline restart retained both
earlier local writes and the replica without replacing prior vectors.

Installer fixtures separately withdrew a destination, Recall and work.
They rejected a different database and incomplete coverage. Recovery
requires a fully verified destination. Where none qualifies, leave the
installation stopped. Repeat these checks on signed packages before release.

All six exchange cases with the current modules and six with the prior
peer modules exercised loss of the last peer permission. The receiver
reported incomplete semantic coverage and returned no withheld hits.
A separate User continued to see complete coverage with no hits. Restoring
the permission restored the same results. The receipt lookup adds one
indexed read to Personal semantic searches when mixed coverage checks
are otherwise inactive. PostgreSQL used an index-only scan in the local
fixture. Measure the cost on a representative installation before release.

### Historical GGUF evidence

The [upgrade fixture](../benchmarks/embedding-service/mlx/README.md#historical-gguf-upgrade-fixture)
passed on these local release tags. Each run starts with the tagged schema
and applies the remaining migrations through 0008.

| Last original migration | Tested tags                            |
| ----------------------- | -------------------------------------- |
| 0001                    | v1.0.0                                 |
| 0004                    | v1.2.0, v1.3.0, v1.4.0, v1.5.0, v1.5.1 |
| 0006                    | v1.6.0, v1.7.0, v1.9.0                 |
| 0007                    | v1.10.0                                |

The archived Worker and repository wrote synthetic vectors for a Personal
Memory Event, an LCM Placeholder, an LCM Summary with lexical anchors and
a curated assertion with supporting evidence. The audit checks current
source text, input hashes, producer settings, unit vectors and complete
chunk sets. It accepts pending placeholders and checks published summary
revisions and anchors. It shares Recall’s approval activity exclusions and
curated evidence checks. Removed evidence, suppressed assertions and
unpublished events fail verification.

A custom model digest remains detectable. A service override can leave
exactly the same metadata and vector bytes as a default write. The tagged
writers did not record independent proof of the service. Local switches
accept both cases when the stored GGUF format and source checks pass.
The receipt records this exception without changing the vectors or
granting transfer permissions. No production signing authority is required.

In the fixture, a trusted observer signs a rule ID, the database identity
and a list of source digests. Each digest covers the ordered set of row
identities, creation times, owner, current revision, inputs, producer
metadata and vector bytes. Koed checks complete text coverage, ignoring
only whitespace trimmed at chunk boundaries. A mapped peer vector with
missing provenance cannot use this local rule. A new source requires its
own evidence. A changed source loses coverage independently.

The verifier reads `runtime/gguf-history.json` only when a trusted
key is compiled into the release. The selection binds the observation,
authority, processing contracts and work approval. Changing an unrelated
permission leaves that evidence valid. A changed or missing proof
requires review. Local Recall and work reuse have separate permissions.
The evidence cannot sign or authorise device transfers. Before enabling a
rule, qualify the actual historical writer and measure the cost of checking
source digests on a representative index. The small fixture exercises the
full source scan without establishing production latency.

A blocked review left the GGUF result IDs unchanged for custom, unobserved
and incomplete rows. A separate run on the stopped upgraded database used
the installer’s PostgreSQL single-user path. With two stamped sources and
one observed historical source, Recall-only evidence left the switch
blocked. With work permission the mixed audit verified all three sources.
The selection still requires separate runtime and host approvals.

### Local switch evidence

On 21 December 2026, the development M2 repeated both round trips with the
compiled release permissions and no host list. Desktop and the CLI agreed
on each plan. MLX → GGUF CPU → MLX and GGUF Metal → MLX → GGUF Metal each
retained three synthetic memories after new writes and offline restarts.
The original vectors stayed unchanged. The tests also rejected stale
confirmation after changes to work claims or policy. These runs used the
source build and staged cores, not the final signed packages.

The [source smoke test](../benchmarks/embedding-service/mlx/README.md#local-switch-smoke-test)
uses a private home, real PostgreSQL and the compiled local policy.
The test runs the source CLI and Desktop management bridge with
staged archives and pinned model files. The integrated React test uses a
headless DOM with stopped services. The separate Electron test uses
simulated device responses. Signed package qualification remains open.

On 18 December 2026 the Apple M2 running Darwin 25.6.0 passed the
GGUF Metal → Swift MLX → GGUF Metal sequence. One synthetic Personal
Memory was written at each step. Each engine found every existing event
once in combined Recall, and individual queries ranked their own event
first. Stored vector fingerprints and row versions stayed unchanged.
The return switch needed no additional download. The same three events
remained searchable on an offline restart.

A separate run used the archived v1.10.0 Worker handler and repository
for the first GGUF Metal write on the current schema. The parent signed
the original source digest with a temporary key. The stopped installer
refused the switch while that evidence was absent. With the observation
in place, Desktop and the CLI agreed on both plans. New MLX and GGUF
writes and an offline restart preserved the original unstamped row, its
vector and all completed jobs. The managed native store still rejects
unknown files. The observation sits alongside it under `runtime/`.

The MLX-first sequence also passed on that Mac. It switched to GGUF on
CPU, wrote a second event, returned to MLX and wrote a third. All prior
rows retained their processing records, vector fingerprints, job IDs and
attempt counts. The test deliberately damaged the disposable MLX tokenizer.
Validation rejected it. Model repair retained the runtime selection and
offline Recall found all three events again. Both runs used a test policy
that grants local Recall and work reuse only.

The CLI also confirmed both legs with the observed v1.10.0 write. After
each confirmation the same destination was unavailable. Both subsequent
writes and the offline restart preserved all earlier events.

Two further runs used a separate import rule and a signed, two-chunk
synthetic event from the opposite engine. In both sequences the React
[onboarding and Settings controls](../benchmarks/embedding-service/mlx/switch-renderer.mjs)
cancelled and reviewed again. Onboarding activated the first switch and
Settings activated the return. The CLI and Desktop agreed on two verified
sources outbound and three on return. A different API Token for each User
verified that the local writer and peer receiver could each recall only
their own events. Both imported chunks survived without a new job. Changing
the peer signing key blocked activation. Restoring the key required a new
review.

On the cached return leg the [race fixture](../benchmarks/embedding-service/mlx/switch-race.mjs)
inserts a synthetic device claim into the stopped PostgreSQL database
between backend validation and the final index check. An active claim
blocks activation. Expiring it restores the previous counts but invalidates
the original plan. Recording a disabled replication policy invalidates the
next plan even though the counts stay constant. In both cases the pointer
stays on the prior runtime. A fresh review enables the return switch. This
test exercises the installer with a local claim row. The authenticated
peer tests below exercise actual claim acquisition and completion.

The Worker test also checks the content-free backlog after each restart.
It counts active events and summaries against their current revision and
uses the queue’s input check for a different producer. Damage to an input
hash and a superseded revision each leave one event pending. In the device
fixture, corrupting a second chunk moves one accepted source to pending
and increases the number waiting for a device claim by one. Restoring the
chunk restores the original counts without changing work ownership.

| Staged runtime               | Archive SHA-256                                                    |
| ---------------------------- | ------------------------------------------------------------------ |
| GGUF 1.7.0, llama.cpp b10514 | `4b3db5fdabc6cbd9225d0b903d8b16e60da7f75d4a0dcd6bb63590e7fe975159` |
| Swift MLX 1.9.0              | `7fb755e0822008a82967f8af15e46992bee3ccfed736a04c4774291447db6360` |

The Swift archive above predates the required MLX notice. Use it only to
identify the local test result. The current inventory verifier rejects it.
The [revised archive](#local-staged-ranking-check) includes the notice.
Its Swift executable and Metal shader have the same SHA-256 digests.

A separate PostgreSQL test changes a stored vector after review. In both
directions, a zero vector or one twice the expected length is excluded
from cross-runtime Recall and work reuse. An incomplete set of chunks
can still return a matching chunk, but Recall reports partial coverage
until one producer provides a complete set for that source generation.

All writes in the M2 smoke tests came from the current supervisor. This small check covers
continuity of verified local Memory only. Older unverified GGUF rows,
received artifacts, Team Memory, hosted results and ranking quality
still require separate evidence.

### Local Personal Device Sync evidence

The [exchange test](../apps/api/src/personal-device-sync/embedding-exchange.test.ts)
uses three disposable PostgreSQL databases for two enrolled devices and
the relay. Set `PDS_EXCHANGE_TEST_DATABASE_URL` to an isolated pgvector
server with permission to create test databases and run
`pnpm --filter @koed-labs/api exec vitest run src/personal-device-sync/embedding-exchange.test.ts`.
The suite skips when the variable is absent.

For the broader regression check, set both `DATABASE_URL` and
`PDS_EXCHANGE_TEST_DATABASE_URL` to a newly created disposable test
database on that server. After building the workspace, run these commands
from the repository root.

```bash
node packages/db/dist/migrate-cli.js
pnpm --filter @koed-labs/api test --no-file-parallelism src/server.test.ts src/personal-device-sync/
```

All 227 tests across ten files passed without skips on the private
PostgreSQL 17 socket. That run included the encrypted Memory Event,
historical Projection and restrictive Project policy tests that required
a database, along with the peer capability and exchange cases below.

Six cases passed with a test-only reciprocal rule and synthetic vectors.
The origin starts with a fixture Projection. The receiver imports
a signed session and its separate projected event through the Worker
and in-process relay. A stale completion leaves that source available.
Display Projection creates the Message without duplicating the accepted
event or scheduling another embedding. In the delayed delivery cases, a
changed policy revision or embedding input still produces a distinct event.
Its chunk positions and item offsets pass the v1 decimal string checks.

Each direction covers a single chunk, two chunks and a two-chunk delivery
after a runtime change. A one-row limit still returns the complete source.
Forcing the second insert to fail leaves no partial artifact, mapping or
vector. A new Worker lease after a lost acknowledgement reuses the same
bytes. A damaged vector removes the affected excerpt from offline Recall
and blocks work reuse and switching until repaired. Tests also cover
competing claims, a changed tokenizer before publication, substituted keys,
a mismatched delivery digest, changed source closure and producer revocation.
Expiring the inbox lease while inserting the second chunk rolls back the
entire result. A subsequent delivery succeeds under a live lease.

In the single-chunk cases, the receiver also seeds and validates the
[encrypted Team fixture](team-saas-synthetic-fixture.md) before import.
A separate Share Grant uses Bob’s imported Captured Session and Memory
Event in Electron Team App. Team work stays pending until the permitted
representation gets its own synthetic vector. The Team score against
the Personal query vector is zero, as expected for the two orthogonal
vectors. Carol can retrieve the representation and cannot search Bob’s
Personal result. Dana receives no Team hit. Revocation removes the Team
result while Bob retains the original Personal vector and Recall access.
The [replica test](../packages/db/tests/fixtures/replica-share.ts) also
requests both representations under Bob’s own permissions. It checks the
grant-scoped pseudonym, the signed event mapping and the content hash before
combining the two raw cosine scores. The same event occupies one slot. With
the Personal page unavailable, only the Team text and citation survive and
coverage is incomplete. Both directions use synthetic vectors. Real Team
inference and any deployment-to-deployment transfer require separate proof.

The PostgreSQL Team regression forces an HNSW lookup with a search list of
one and verifies the index name in the executed plan. The closest unfiltered
neighbour has the wrong generation. In both directions the scoped exact
query returns the eligible item at a limit of one. A different session or
a narrower grant set excludes the incompatible item from coverage too.
This small adversarial check does not measure approximate retrieval quality
or latency on a production corpus.

The fixture supplies the query embedding and signs a deletion on behalf of
the origin and test Authority. The Workers fetch refreshed certificates
and lifecycle controls through the authenticated relay. The receiver
removes the source from Recall. Both devices acknowledge the deletion
before the Authority records completion.

To repeat the mixed-version check, also set `KOED_TEST_PDS_PEER_ROOT`
to a trusted local Koed 1.7.0 `koed-runtime` directory. This loads code
from that release. All six cases passed with this setting. For the GGUF
sender the test uses the released session and artifact codecs and relay
client for the source and Projection. For the GGUF receiver it runs the
released Worker and repository. Both directions compare the decrypted
retained package with the original signed bytes.

The 1.7.0 Worker accepts the session but checks for the artifact protocol
at the root of the record. The protocol lives in the signed manifest.
That Worker rejects even the projected event with `PdsCryptoPackageError`
before checking the model. Its direct codec tests below bypass that step.
The updated Worker processed the same delivery with the original bytes.
Only current Workers produced or reused the verified cross-runtime
embeddings. Both versions ran against the candidate schema. Two installed,
signed applications and upgrades of their live queues still need testing.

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

### Local staged ranking check

The [untimed results](../benchmarks/embedding-service/mlx/m2-staged-results.json)
use the revised MLX archive beginning `956053a0` and the GGUF archive
beginning `4b3db5fd`. The test compares both query producers with four
indexes. The two mixed indexes use opposite producer assignments for each
of 36 distinct texts. No additional inference is needed to swap assignments.
All eight comparisons matched the GGUF baseline on the first result for
12 of 12 questions, all 11 labelled hits at five and mean reciprocal rank
of 0.8864. Across both mixed indexes GGUF queries retained 120 of 120
top-five entries and MLX queries retained 118 of 120.

For each question and text, subtract the cosine against the other producer's
document from the cosine against the query producer's document. The table
summarises 432 paired differences per query producer. It also counts the
top-five slots occupied by that producer across both assignments.

| Query producer | Own slots | Mean difference | 5th percentile | Median    | 95th percentile |
| -------------- | --------- | --------------- | -------------- | --------- | --------------- |
| GGUF           | 60/120    | −0.000952       | −0.004064      | −0.001065 | 0.002325        |
| MLX            | 60/120    | 0.001462        | −0.001823      | 0.001582  | 0.004604        |

Both passed the local 45–55% share check. The signs of the means indicate
a small score advantage for MLX documents with both query producers.
This sample cannot rule out systematic effects on a larger index.
The [pgvector screen](../benchmarks/embedding-service/mlx/pg-ranking.mjs)
repeated all eight comparisons with sequential exact scans and HNSW scans,
each with and without a scope filter. The filtered table contained 24 extra
rows identical to query vectors. Every scan returned all 36 eligible IDs
exactly once and excluded every out-of-scope row. The test inspected the
query plans to confirm index use. All 32 comparisons on each installation
matched the corresponding in-memory relevance, overlap and producer counts.

| PostgreSQL     | pgvector | First results | Lowest top-five overlap | Labelled hits at five |
| -------------- | -------- | ------------- | ----------------------- | --------------------- |
| Bundled 17.6   | 0.8.3    | 12/12         | 59/60                   | 11/11                 |
| Homebrew 17.10 | 0.8.4    | 12/12         | 59/60                   | 11/11                 |

The first 32 comparisons used a search breadth of 64 for at most 60 vectors.
Another 24 comparisons per database used a breadth of 16. Each of the three
modes below covered 12 questions across eight query and index pairings.
The reference for each pairing was its own exact scan. Both database builds
returned the same aggregate results. No excluded row appeared in any result.

| HNSW at breadth 16                                 | Searches with fewer than five hits | Top-five entries shared with exact search |
| -------------------------------------------------- | ---------------------------------: | ----------------------------------------: |
| No filter, fixed scan                              |                               0/96 |                                   480/480 |
| Filter, fixed scan                                 |                               8/96 |                                   472/480 |
| Filter, strict iterative scan with a limit of five |                               0/96 |                                   480/480 |

**The fixed filtered scan failed to fill the top five.** Each pairing lost
one slot, including GGUF alone. Between four and twelve permitted rows
survived filtering. All first results and labelled hits still matched.
Both producers accounted for half of their returned mixed slots (59/118).
With `hnsw.iterative_scan = strict_order`, the index kept looking for
permitted rows. Each producer accounted for 60/120 slots and the lowest
top-five overlap against the original GGUF baseline was 59/60.

These settings were local to the benchmark transaction. Repeat the test
on signed packages at deployment scale before approving an approximate
search configuration. The separate local switch, Team and device tests
cover authorisation and the full request paths.

The staged service and model contract came from the verified Base tree.
With a one-second idle timeout, the Swift child exited. Concurrent embedding
and tokenization woke one replacement in 1.19 seconds. Child RSS was
736 MiB before idle and 729 MiB after wake. Interrupting a two-input batch
surfaced an error. The next query recovered on Metal and matched the
original above 0.9999 cosine. These are single observations on this Mac.

### Stability across mixed indexes

On 19 December 2026 the same staged M2 runtimes repeated the original
12 questions and ran a [second synthetic fixture](../benchmarks/embedding-service/mlx/near-ties.mjs)
with 12 more. Each fixture used 36 distinct documents. For each question,
the [exact cosine check](../benchmarks/embedding-service/mlx/README.md#mixed-indexes-and-similar-documents)
bounds the result across every assignment of those document vectors to
GGUF or MLX. It compares each query engine with the original GGUF-only
ranking. The [saved results](../benchmarks/embedding-service/mlx/m2-staged-results.json)
include the dataset hashes and runtime pins.

| Fixture           | Query engine | Unchanged first results | Minimum shared top-five slots | Labelled hits at five |
| ----------------- | ------------ | ----------------------: | ----------------------------: | --------------------: |
| Retrieval Arena   | GGUF         |                   12/12 |                         59/60 |                 11/11 |
| Retrieval Arena   | MLX          |                   12/12 |                         59/60 |                 11/11 |
| Similar documents | GGUF         |                   12/12 |                         59/60 |                 12/12 |
| Similar documents | MLX          |                   12/12 |                         60/60 |                 12/12 |

All 54 token sequences and round trips in the second fixture matched.
Minimum cosine was 0.99914 for corresponding documents and 0.99927 for
queries. The first result was stable even on the question where the
labelled answer ranked second. The two fixed mixed assignments returned
59/120 GGUF documents for GGUF queries and 60/120 MLX documents for MLX
queries. No private records were used.

These bounds apply to the measured vectors and exact cosine ordering with
a fixed tie-break. Signed binaries, different hardware, approximate search,
other input distributions and CUDA still require independent qualification.

## CUDA compatibility screen

On 20 December 2026 the [synthetic comparison](../benchmarks/embedding-service/mlx/README.md#cuda-compatibility-screen)
ran on an Apple M2 and a temporary Runpod A40. **Direct MLX and CUDA
retrieval passed on this sample. The full screen failed.** This evidence
does not grant hosted eligibility under [ADR 0071](adr/0071-embedding-space-compatibility.md)
or affect the Mac release decision.

The Mac used macOS 26.6.2, Swift MLX 8-bit and Metal GGUF Q8_0. Both GGUF
runtimes used llama.cpp b10514 at `7221e24f5`. The Linux add-on matched the
catalog archive, manifest and executable inventory. Driver 595.112.07
offloaded 29/29 layers. The same Qwen3 Embedding 0.6B inputs used last-token
pooling and 1,024 normalised values. All 106 token sequences and round trips
matched, as did both chunks of the long input. Minimum MLX/CUDA cosine
was 0.998497 for documents and 0.998692 for questions.

The combined fixture had 72 distinct texts after removing four duplicates.
Each row compares exact cosine rankings with Metal GGUF searching its own
index. Both direct paths kept all 23 labelled hits at five and mean
reciprocal rank of 0.9217. With reversed MLX/CUDA assignments, MLX queries
returned 121/240 results from MLX and CUDA queries returned 119/240 from CUDA.

| Query engine | Documents                                            | Same first result | Shared top-five slots |
| ------------ | ---------------------------------------------------- | ----------------: | --------------------: |
| Swift MLX    | CUDA GGUF                                            |             24/24 |               119/120 |
| CUDA GGUF    | Swift MLX                                            |             24/24 |               119/120 |
| Metal GGUF   | CUDA GGUF                                            |             24/24 |               119/120 |
| CUDA GGUF    | Metal GGUF                                           |             24/24 |               119/120 |
| Metal GGUF   | Alternating Metal and CUDA, Metal on even input rows |             23/24 |               119/120 |

Three findings need follow-up before hosted qualification.

- **Repeatability.** Of 192 query comparisons with the first single-input
  pass, 20 fell below 0.9999 cosine. Repeating singles alone reached
  0.999708. Each reversed batch size reproduced the same five misses.
  Repeating the forward batch of four matched the previous batch of four.
  This points to an order or request-history effect. The cause remains open.
  Across ten index layouts, all first results held. Reversing each batch size
  swapped the same two unlabelled items in fifth and sixth place for one
  question in one three-producer rotation. Labelled hit rate and reciprocal
  rank held. Isolate request history with fresh processes on the target build.
- **Near ties.** The 12 similar-document questions kept their first results
  in every tested layout. The Arena temporal conflict reproduced the earlier
  reversal. The Metal baseline favoured the superseded decision (grade 1) by
  0.001056. One alternating index favoured the current decision (grade 3)
  by 0.000256. Both remained in the top five. This still fails the strict
  first-result rule. Check the final permission-aware Recall path before
  considering any change to that rule.
- **Filtered search.** On PostgreSQL 17.10 and pgvector 0.8.4, each mode
  covered 720 searches across three query engines and ten index layouts.
  Fixed HNSW breadth 16 left 247 searches short by 517 slots in total after
  filtering. Strict iterative scans at 16 and broad scans at 144 each
  recovered all 3,600 top-five slots from their matching exact scans.
  No excluded rows escaped the filter. A second disposable database
  reproduced the counts. Test the actual hosted search settings at scale.

The probe used public synthetic data and a loopback server. It did not test
hosted permissions, transfers, work ownership, outages or end-to-end Recall.
The input SHA-256 was `234b0a1cac52a8a6908a809a6b25141f4466cbde939887b1f98017104ad04f54`.
The CUDA archive SHA-256 was `b63eca8bb05e1ef37e38bcd3d70edda3edb9b0fe984a35e9f18aa77fb4b07188`.

## Staged Metal comparison

On 18 December 2026 the Apple M2 passed all three local performance checks.
Competing embedding work was paused for the two-minute window. The timed
and retrieval runs matched on all artifact hashes, service settings, host
and fixture identity. The [aggregate results](../benchmarks/embedding-service/mlx/m2-staged-results.json)
include the exact pins, both launch pairs and eight retrieval comparisons.
The two reversed assignments came from the later untimed check.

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

## Fresh-install capability rehearsal

On the development M2 running macOS 26.6.2, the shared installer used a
test catalog with the capability policy enabled and no chip approvals.
The Desktop setup harness and source CLI used a disposable home each,
the signed 1.9.0 MLX core, the staged 1.7.0 GGUF alternative and local
checkpoint files. The Metal device and command queue check passed.
The installer verified the model and ran the two-input Swift inference
check before activation. Desktop also exercised cancellation and low disk
space. A second CLI install with downloads blocked reused the selection
and downloaded zero bytes. Neither installation needed a GGUF standby.

This rehearsal used local fixtures. Signed Desktop and standalone packages
still need clean-host qualification.

## Release decision

| Environment                                          | Evidence                                                                                                                | Release qualification complete |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Apple M2, 16 GiB, macOS 26.6.2, local candidate      | Local npm and Electron supervisor, Metal comparison, Recall, recovery and upgrade passed. Signed qualification pending. | No                             |
| Signed Desktop and standalone packages on clean Macs | No qualified combinations yet                                                                                           | No                             |
| Other Apple silicon chips and OS versions            | Untested                                                                                                                | No                             |

The [signed Swift executable](#local-signed-candidate-on-20-december-2026)
passed a development rehearsal. The earlier package tests used ad-hoc builds.
The macOS 26 deployment floor, clean-host behavior, sustained performance,
signed Desktop and standalone distribution still require qualification.
A release with an MLX pin must retain the GGUF core and provide separate
reviewed MLX archive, manifest and frozen inventory evidence. Test the
[capability policy](adr/0031-verified-embedding-acceleration.md#capability-based-selection-on-a-fresh-mac)
on the deployment floor and representative newer Macs. Include unavailable
Metal, an excluded host, a failed inference check and a successful offline
restart. Record the signed pins and any exceptions. A new chip or OS patch
requires no additional allowlist entry. Withdraw the default by disabling
`macos.mlx.freshInstall.enabled` while retaining both reviewed pins.
