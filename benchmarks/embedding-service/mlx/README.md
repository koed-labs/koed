# Qwen3 MLX versus llama-server on Apple silicon

This experiment runs the existing Embedding Service scheduler, chunker,
HTTP client and vector normalization against two disposable loopback servers.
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
  Top-five overlap measures shared membership. Hit count and mean reciprocal
  rank use the first positive, non-forbidden match for each question with
  positive labels. This pooled fixture test omits scope filters, authorization,
  approximate search and the rest of Recall.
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
