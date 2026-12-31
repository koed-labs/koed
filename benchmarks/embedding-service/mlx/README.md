# Qwen3 MLX versus llama-server on Apple silicon

This experiment runs the existing Embedding Service scheduler, chunker,
HTTP client and vector normalization against two disposable servers.
The Swift child uses a private Unix socket. The llama-server and Python
processes use loopback TCP.
The native Swift executable uses MLXEmbedders and SwiftNIO. A Python MLX
implementation is available as a reference. The benchmark leaves Koed's
runtime selection, database, model installation and compatibility rules alone.

## Reproduce

For the Swift run use Apple silicon, macOS 26, the Swift 6.4 Command Line
Tools, the bundled Koed Q8_0 model and launcher, and the workspace dependencies.
Set `MLX_BENCH_DIR` to an absolute path for a dedicated local work directory.
From the repository root run

```sh
pnpm --filter @koed-labs/shared build
pnpm --filter @koed-labs/embedding-service build
pnpm --filter @koed-labs/evals build
bench=benchmarks/embedding-service/mlx
work="${MLX_BENCH_DIR:?Set MLX_BENCH_DIR first}"
export MLX_BENCH_DIR
mkdir -p "$work/model"
revision=407ad2329cd30702720aafe83f74a1ba30fdfbca
for file in config.json tokenizer.json model.safetensors; do
  curl -fsSL --retry 3 "https://huggingface.co/mlx-community/Qwen3-Embedding-0.6B-8bit/resolve/$revision/$file" -o "$work/model/$file" || exit 1
done
node --test "$bench/metrics.test.mjs"
swiftc -O "apps/embedding-service/native/mlx/Sources/Tokenizer.swift" "apps/embedding-service/native/mlx/Tests/TokenizerCheck.swift" -o "$work/tokenizer-check"
"$work/tokenizer-check" "$work/model"
"$bench/build-swift.sh"
node "$bench/run.mjs" --swift > "$work/swift-compatibility.json"
node "$bench/run.mjs" --swift --timed > "$work/swift-timing.json"
```

The build script pins Swift packages with `Package.resolved` and uses the
native SwiftPM builder. Swift 6.4 flags this builder as deprecated. It skips
the Metal compiler step that requires an additional Apple toolchain. The
script extracts only the precompiled GPU shader library
from the macOS 26 arm64 mlx-metal 0.33.0 wheel. It verifies both the archive
and the library by SHA-256. Set `MLX_METALLIB` to use a matching local library.
Keep the resulting `koed-mlx-server` and `mlx.metallib` together in
`$MLX_BENCH_DIR/swift`. The Swift benchmark requires no Python installation.
The benchmark uses the [native service sources](../../../apps/embedding-service/native/mlx). The Swift comparison uses the production child supervisor. The GGUF reference captures verbose offload evidence during the untimed pass. See [candidate qualification](../../../docs/swift-mlx-qualification.md) for the installer and idle-wake checks.

For the optional Python reference, use the same model directory and shell.

```sh
uv venv --python 3.12 "$work/venv"
uv pip install --python "$work/venv/bin/python" -r "$bench/requirements.txt"
node "$bench/run.mjs" > "$work/compatibility.json"
node "$bench/run.mjs" --timed > "$work/timing.json"
```

The runner checks the SHA-256 of all three [MLX checkpoint files](https://huggingface.co/mlx-community/Qwen3-Embedding-0.6B-8bit/tree/407ad2329cd30702720aafe83f74a1ba30fdfbca)
and the canonical GGUF. It defaults to the launcher and model under
`KOED_HOME` or `~/.koed`. Override with `LLAMA_SERVER_BINARY` and
`KOED_EMBEDDING_MODEL_PATH`. Run the compatibility pass first to verify
full Metal offload in verbose launcher logs. Unstaged timed runs force the same device
and GPU layers with normal Koed logging disabled. Avoid concurrent GPU work.

### Compare staged release files

Follow [the package setup](../../../docs/swift-mlx-qualification.md#exercise-local-packaged-candidates)
to build the Base component and stage both native cores. Use
`--swift --staged` to load that service tree, verify the inventories and
record the exact archive and manifest digests. The GGUF checkpoint still
comes from `KOED_EMBEDDING_MODEL_PATH` or the standard local model path.
Staged runs require full Metal offload evidence on each launch, including
timed runs. Only start the timed pass after competing GPU work is paused.

```sh
# Verify the staged service, idle exit, concurrent wake and recovery.
node "$bench/native-smoke.mjs" --staged
node "$bench/run.mjs" --swift --staged > "$work/staged-parity.json"
# Run separately during the agreed two-minute window.
node "$bench/run.mjs" --swift --staged --timed > "$work/staged-timing.json"
```

## Mixed indexes and similar documents

The untimed comparison reports `mixedBounds` for exact cosine search. For
each query, assign the lower of the two document scores to the original
GGUF winner and the higher score to each competitor. If the winner survives,
it wins under every GGUF/MLX assignment of these documents. Repeat with
the original top five as a group to bound shared slots, and with all
positively labelled documents to bound the best relevant rank. Ties use
the original document order. Different queries can have different worst
assignments. The aggregate lower bounds need not occur in one index.

Require unchanged first results, at least 95% shared top-five slots and
no loss in labelled hits at five or mean reciprocal rank. The two fixed
mixed assignments still measure preference for a particular producer.

Run a second small synthetic fixture with
`node "$bench/run.mjs" --swift --staged --near-ties` after setting up
the staged comparison. Its 12 questions each have one labelled document
and two similar alternatives. It exercises names, flags, numeric values,
negation and multiple languages. The longer chunking control stays the
same. Use this flag separately from timing, private vectors and pgvector.
The [aggregate results](m2-staged-results.json) record both datasets
and the shared runtime pins.

## CUDA compatibility screen

This untimed experiment compares the public Arena and similar-document
fixtures separately and together. It uses 76 documents, 72 distinct texts
and 24 questions. It makes no changes to runtime eligibility. See the
[A40 results](../../../docs/swift-mlx-qualification.md#cuda-compatibility-screen).

1. Complete the Mac setup above. Use a fresh work directory with the Swift
   binary, shaders and MLX model. Keep the same workspace build throughout.
   From the repository root run

   ```sh
   node "$bench/run.mjs" --swift --cuda-fixture > "$work/baseline.json"
   ```

   This writes the Mac vectors and labels to `local.json`. The separate
   `input.json` holds only synthetic inputs, model and runtime pins, public
   download URLs and server arguments. The exporter rejects all other flags.

2. On an authorised, disposable Linux x64 CUDA host, use an empty private
   directory with Python 3.10+, curl, tar, nvidia-smi and a free loopback
   port 18643. Copy only `input.json` and `cuda-probe.py` there. Run
   `python3 cuda-probe.py`. Use only the trusted file you generated locally.
   It supplies the download hashes and launch arguments. The probe verifies
   the archive, manifest, executable and GGUF, checks full GPU offload,
   then compares single requests and batches of 2, 4 and 8 in both orders.
   Copy `cuda.json` back to the Mac work directory and release the host.
3. Use a disposable PostgreSQL instance with pgvector 0.8+ and the `koed`
   role. Set `KOED_TEST_PG_SOCKET` to its private absolute socket directory,
   `KOED_TEST_PG_PORT` to its port and `KOED_TEST_PG_DATABASE` to the database
   with the vector extension installed. Run on the Mac

   ```sh
   pnpm --filter @koed-labs/db build
   node --test "$bench"/*.test.mjs
   node "$bench/cuda-screen.mjs" > "$work/report.json"
   ```

The scorer checks the input digest on both sides, token IDs, round trips,
chunk text and vector shape. It requires paired cosine of at least 0.99,
repeat and batch cosine of at least 0.9999, and the ranking criteria above.
Across reversed pair assignments each query engine must supply 45–55% of
its own top-five results. The combined fixture also tests three rotations
of all three producers. Filtered indexes include 72 out-of-scope query
copies. Each approximate scan is compared with its own exact scan.
A failed threshold writes the aggregate report with a nonempty `failures`
list and exits 1. Missing evidence or an invalid fixture aborts scoring.
The fixed breadth of 16 is deliberately included to expose incomplete
searches even when iterative scans pass.

## What is measured

- The adapter implements the four requests Koed uses. It preserves decomposed
  Unicode like the GGUF tokenizer. The native tokenizer uses the checkpoint's
  byte-level BPE merges, split expression and special tokens. It skips NFC
  normalization. Long pieces use ranked merges with a priority queue.
  Both adapters omit automatic special tokens for counting. Inference uses
  one appended EOS token, right padding, causal attention, the last
  real token and L2 normalization. A dedicated worker serializes Swift inference while the network loop stays responsive.
- The compatibility pass uses 12 questions with Koed's query instruction and
  40 document rows from Retrieval Arena. It checks token IDs, text round trips,
  chunk boundaries on a longer input, batch versus single outputs and aligned
  vector cosine. Four duplicate document texts have different IDs, so retrieval
  uses the first occurrence of each text and maps equivalent labels together.
- Exact cosine rankings compare each query and index combination with GGUF
  queries against GGUF documents. The mixed index alternates by original row.
  A second pass swaps every document's producer without repeating inference.
  Each query sees each text once from each producer across the two indexes.
  Check both assignments against the same relevance and overlap limits.
  With unchanged rankings, exactly half the top-five slots come from the
  query's own producer. Flag a deviation over five percentage points in
  either direction, consistent with the 95% overlap screen. Also report
  the distribution of paired cosine differences across every query and
  unique text. These small-sample diagnostics cannot certify neutrality.
  Top-five overlap measures shared membership. Hit count and mean reciprocal
  rank use the first positive, non-forbidden match for each question with
  positive labels.
- The optional `--pgvector` screen runs the same public vectors through a
  temporary PostgreSQL table. Set `KOED_TEST_PG_SOCKET` to an isolated Unix
  socket directory, `KOED_TEST_PG_PORT` to its port and `KOED_TEST_PG_DATABASE`
  to a test database with pgvector installed and the local `koed` role.
  Run `node "$bench/run.mjs" --swift --staged --pgvector`. This mode rejects
  `--stored` and `--timed`. No additional inference is needed within the run.
  Compare sequential exact scans and HNSW scans with a breadth of 64 before
  and after introducing 24 excluded vectors identical to the queries. Require
  all 36 distinct eligible IDs. Repeat at `hnsw.ef_search = 16` with iterative
  scans disabled. Keep the SQL limit at 36 to observe the actual number of
  eligible results. Report missing top-five slots for the fixed filtered
  scan. Then require five results with `hnsw.iterative_scan = strict_order`
  and `LIMIT 5` under the same filter. Verify the query plan in each case.
  All modes must exclude forbidden rows, match first results, share at least
  95% of the top five with GGUF and preserve labelled hits and reciprocal
  rank. Check first results and overlap against each pairing’s exact scan
  too for the smaller breadth. Missing labels contribute zero to reciprocal
  rank. Require 45–55% own-producer share across both mixed assignments,
  counting only returned slots. An incomplete fixed scan remains unsuitable
  for use even if its ranking metrics pass. Application authorisation and
  larger approximate search workloads require separate checks.
- Optional `--stored` reads 5 to 256 existing normalized 1024-dimensional
  GGUF vectors from standard input, one JSON array per line. Pipe from an
  authorized read-only source without saving vectors. The runner never opens
  a database. It compares both query sets against the same stored vectors in
  memory and emits only aggregate agreement. There are no relevance labels for
  that sample.
- The timing pass launches GGUF, MLX, MLX and GGUF in sequence. Each launch
  measures readiness and the first request, warms up a four-document batch,
  then repeats single questions and four-document batches for about 11 seconds
  each. Each batch document combines five fixture texts. The input set cycles
  from the same starting point for each launch. Timings cover tokenization,
  local HTTP, inference and normalization in the adapter. Throughput counts
  Koed input tokens, excluding padding and added special tokens. End RSS is a
  process snapshot and excludes some GPU allocations.

## Staged Swift results on M2

The [staged Metal comparison](../../../docs/swift-mlx-qualification.md#staged-metal-comparison)
measured 1,505 batch input tokens/s for Swift MLX and 1,066 for llama-server.
Warm query p95 was 43.8 ms and 39.4 ms respectively. See the
[aggregate report](m2-staged-results.json) for artifact hashes, launch order,
sample counts and retrieval results.

## Prototype Swift results on M2

These historical measurements predate the supervised process and readiness probe.
On 18 December 2026, the release build with MLX Swift 0.33.0 and
MLXEmbedders 3.33.0 ran against llama-server build 10514 (`7221e24f5`)
on an Apple M2 with 16 GiB and macOS 26.6.2. Koed used four llama-server
CPU threads, a 512-token microbatch and eight tokens of headroom.

| Measurement                 |   GGUF Q8_0 Metal | Swift MLX 8-bit |
| --------------------------- | ----------------: | --------------: |
| Single query p50, pooled    |           30.8 ms |         40.2 ms |
| Single query p95, pooled    |           35.3 ms |         42.2 ms |
| Single query count          |               705 |             546 |
| Batch tokens/s, pooled      |             1,173 |           1,615 |
| Batch tokens/s, first pair  |             1,217 |           1,648 |
| Batch tokens/s, second pair |             1,129 |           1,582 |
| Four-document batch count   |                98 |             135 |
| Batch p50, pooled           |          219.0 ms |        159.9 ms |
| Batch p95, pooled           |          238.8 ms |        172.8 ms |
| Process ready, two launches |      629 / 426 ms |    585 / 577 ms |
| First query after readiness |        72 / 51 ms |      80 / 69 ms |
| Process RSS after workloads | 1,632 / 1,656 MiB |   693 / 694 MiB |

Swift MLX processed 37.7% more input tokens per second in four-document
batches. The advantage held in both launch orders. Median single-query
embedding took 9.4 ms longer with Swift. These short runs cover a repeated
fixture set on one Mac. The RSS snapshots do not establish total unified
memory consumption. Compare each implementation with its own Metal baseline
because llama-server performance differed substantially between sessions.

## Python reference results on M2

On 18 December 2026, an Apple M2 with 16 GiB and macOS 26.6.2 ran
llama-server build 10514 (`7221e24f5`) and MLX 0.33.0 with mlx-lm 0.32.2.
The adapter used four CPU threads for llama-server, a 512-token microbatch
and eight tokens of headroom. The two passes used opposite launch orders.

| Measurement                 |   GGUF Q8_0 Metal |        MLX 8-bit |
| --------------------------- | ----------------: | ---------------: |
| Single query p50, pooled    |           39.9 ms |          58.7 ms |
| Single query p95, pooled    |           66.6 ms |         117.7 ms |
| Single query count          |               475 |              312 |
| Batch tokens/s, pooled      |               761 |              699 |
| Batch tokens/s, first pair  |               946 |              796 |
| Batch tokens/s, second pair |               580 |              599 |
| Four-document batch count   |                65 |               59 |
| Process ready, two launches |      795 / 505 ms | 1,635 / 1,998 ms |
| First query after readiness |        67 / 82 ms |       81 / 79 ms |
| Process RSS after workloads | 1,635 / 1,657 MiB |    689 / 818 MiB |

Both backends slowed in the second pair. GGUF had lower query latency in
both pairs. The batch throughput lead changed hands, so the pooled difference
needs a longer controlled run before drawing a conclusion. RSS alone cannot
establish a difference in total unified memory use. These are measurements
of the Python prototype and the packaged launcher on one machine.

## Compatibility results for both MLX implementations

Both implementations produced the same tokenization counts, top-five overlap
and relevance metrics against the pinned GGUF. Across the 40 document rows
and 12 queries, the minimum paired cosine was
0.99940 for documents and 0.99911 for queries. All 56 token ID sequences and
round trips agreed after skipping NFC normalization. The long input produced
the same two chunks. Four query vectors per backend were also checked in a
batch against individual requests. The lowest within-backend cosine was 0.999997.

| Queries | Index (36 unique texts) | First result matches | Top-five membership shared |
| ------- | ----------------------- | -------------------: | -------------------------: |
| MLX     | GGUF                    |                12/12 |                      60/60 |
| GGUF    | MLX                     |                12/12 |                      59/60 |
| MLX     | MLX                     |                12/12 |                      59/60 |
| GGUF    | Mixed                   |                12/12 |                      60/60 |
| MLX     | Mixed                   |                12/12 |                      59/60 |

All combinations, including the GGUF baseline, found a relevant item in the
first five for all 11 labelled queries. Mean reciprocal rank was 0.886.
This is an exploratory check using a small pooled corpus. The result supports
further testing of vector reuse. The [portable artifact compatibility rules](../../../docs/adr/0020-portable-personal-derived-artifact-replication.md)
still require matching identities for cross-device import.

## Historical GGUF upgrade fixture

Use a disposable PostgreSQL 17 cluster with pgvector, a private Unix socket,
a test role named `koed` with database creation rights and no real Memory.
The script creates and drops one randomly named database. Supply its socket
directory in `KOED_TEST_PG_SOCKET` and port in `KOED_TEST_PG_PORT`. From the
repository root, with workspace dependencies installed, run the following.

```sh
pnpm source-runtime:prepare
writer="$(node benchmarks/embedding-service/mlx/legacy-build.mjs v1.10.0)"
KOED_LEGACY_RELEASE="$writer" node benchmarks/embedding-service/mlx/legacy-upgrade.mjs
```

The [builder](legacy-build.mjs) resolves a local v1 tag to a commit,
archives the database, shared, core and Worker sources under `scratch/`
and builds the historical writer with installed third-party dependencies.
It links internal packages to that archive. The upgrade script runs the old
migrations and Worker against a synthetic service before applying current
migrations. See [tested tags and schemas](../../../docs/swift-mlx-qualification.md#historical-gguf-evidence).
The test records the commit and checks preservation and admission only.

The Worker saved configured Qwen3 model metadata, including a possible
`KOED_EMBEDDING_MODEL_SHA256` override. Its response parser checked the model
and dimensions. The test returns the same synthetic vector from both the
default endpoint and an override of `EMBEDDING_SERVICE_URL`. Their stored
processing metadata and vector bytes match. Neither the local processing
epoch nor a signed original observation existed in the release.

The [test observer](legacy-observer-fixture.mjs) uses a temporary Ed25519
key and test policy in the benchmark process. Before upgrade, it signs the
database identity and the digest of one complete synthetic source. A second
write with indistinguishable settings stays unverified. The fixture tests
local Recall with a synthetic query vector under both rules. Only the rule
with explicit work permission suppresses another job. Both rules leave the
unstamped row ineligible for verified cross-runtime publication.

The upgrade fixture also writes a Hosted Personal GGUF artifact through
the current repository and removes the replication policy. Both the GGUF
and mixed audits must reject that artifact while preserving the original
local row, its vector bytes and its transaction IDs.

The test compares GGUF result IDs before and after a blocked review,
including a custom digest and a partially written source.
Negative controls include shortened excerpts with valid hashes, damaged
vector bytes with an unchanged norm, a peer mapping, stale policy, missing
evidence and a modified signature payload. No inference service or network
connection is required. The fixture cannot certify any real installation.

## Local switch smoke test

Use a supported Apple silicon Mac with the two staged cores, the pinned MLX
checkpoint and a local copy of the pinned GGUF file. Set `MLX_BENCH_DIR`,
`MLX_STAGE_DIR`, `GGUF_STAGE_DIR` and `GGUF_FIXTURE_PATH` as for the staged
installer checks. Leave other smoke modes unset. Run from the repo root.

```sh
pnpm source-runtime:prepare
MLX_SWITCH_TEST=gguf-metal node benchmarks/embedding-service/mlx/installer-smoke.mjs
MLX_SWITCH_TEST=mlx-metal node benchmarks/embedding-service/mlx/installer-smoke.mjs
```

Each run creates a disposable home and tests three synthetic memories.
The GGUF-first run returns from Swift MLX to GGUF on Metal. The MLX-first
run switches to GGUF on CPU and back. In Desktop mode the CLI and Desktop management
bridge must agree on the plan after each write. Check the active backend,
original producer, vector fingerprints, row versions and distinct Recall
hits after the switch and once more after repair and restart.

The default fixture uses the release Recall and work permissions without
host-specific approvals. Only peer and policy-change tests supply alternate
permissions in their test processes. The fixture serves
the staged archives and models from disk with the normal digest checks.
A cached return switch must require zero download bytes. In Desktop mode the
[claim test](switch-race.mjs) uses the selected PostgreSQL binary in
single-user mode to inject an active device claim just before activation.
The installer must preserve the current selection. Expiring the claim and
changing the replication policy must each invalidate prior consent even
when coverage totals agree. Only a freshly reviewed plan can activate.
By default the fixture grants no artifact import rights. These runs are untimed.

Set `MLX_SWITCH_PEER=1` to exercise the separately approved import rule.
Before starting the services, the test starts the installed PostgreSQL
binary in the empty test home and runs the authenticated exchange fixture.
An in-process relay delivers a signed event and two synthetic chunks from
the opposite engine. The test keeps the receiving database for switching.
It checks Recall with separate API Tokens for the receiver and local writer,
monitors both chunks for rewrites or jobs, and changes the producer key
during a cached switch. Restoring that key requires a new review.

Set `MLX_SWITCH_CLI=1` to confirm both plans through the CLI. This also
checks that the active destination stops being offered after each switch.
The Desktop modes cover interrupted reviews and work claims separately.

To simulate permission withdrawal in the disposable CLI home, use
`MLX_SWITCH_TEST=gguf-metal MLX_SWITCH_PEER=1 MLX_SWITCH_CLI=1 MLX_SWITCH_WITHDRAWAL=1`.
After the first confirmation, the fixture changes a CUDA permission before
launching MLX. After the MLX write, it withdraws one of the required local
Recall permissions. Status, automatic repair and replay of the old plan must
fail without moving the selection. A newly reviewed GGUF plan must still pass
under the reverse grants. The final offline start checks all prior results.
These changes are confined to the preload fixture.

Set `MLX_SWITCH_UI=1` to exercise the Desktop React components and main
controller with the actual installation manager in a headless DOM. The
outbound leg uses onboarding and the return leg uses Settings. Both cancel
and reopen the review before confirming. This check uses stopped services.
Electron IPC and signed builds require separate tests.

For a historical first write, build the tagged writer above and run this
additional case in the same shell.

```sh
KOED_LEGACY_RELEASE="$writer" MLX_SWITCH_TEST=gguf-metal node benchmarks/embedding-service/mlx/installer-smoke.mjs
```

Only the first write uses the archived Worker handler and repository on
the current schema. The real staged GGUF service supplies the vector.
The first review must accept the unstamped GGUF source without a signed
observation. Confirm that both switches retain it and that the Worker
leaves its vector and missing processing contract unchanged.
The other runs use current writers
throughout. The separate upgrade fixture covers original database schemas.
