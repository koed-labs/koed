# Storage experiment

**For design review only.** Does a verified reference to an existing journal
line or encrypted body cost less than another copy? Run the four trials below
to compare the ordinary schema with two compact layouts. Starting Koed normally
does not enable either layout. Do not use these codecs or SQL on a real database.

## Reproduce

Tested on Linux/WSL, Node 24, with the repository's pnpm version. Use a non-root
account. Put PostgreSQL 17 binaries including `pg_config` on PATH, with matching
server headers and pgvector installed. The native codecs also need a C compiler,
GNU ld, zstd and its development headers. The temporary filesystem must permit
loading shared libraries. No AI Client account, GPU, model, Docker or existing
database is required.

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -b apps/api packages/mcp-server
node scripts/storage-experiment/run.mjs
```

The runner makes a private temporary PostgreSQL cluster with no TCP listener
and uses loopback for the test API. It generates two Codex transcripts (one
paginated), runs separate processes for each layout, and stops and removes the
cluster on normal exit or a failed trial. It does not read a transcript archive.
The database role is a **disposable local superuser** because PostgreSQL loads
native types and reads journal files. This is not a hosted deployment model.

## What to review

1. [Runner](../scripts/storage-experiment/run.mjs) and
   [trial](../scripts/storage-experiment/trial.mjs). The control goes through
   normal transcript ingestion. The compact trial appends both journals, removes
   the input files, then calls the same Projection code with the append results.
   It retains those results in memory; this is not a process restart test.
   Both paths build LCM nodes and write deterministic 1,024-dimensional test
   vectors derived from the embedding inputs. This measures persistence, not
   inference speed or retrieval quality.
2. [Custom migration](../scripts/storage-experiment/drizzle/0007_storage_experiment.sql).
   [Migration setup](../scripts/storage-experiment/migrate.mjs) copies the normal
   Drizzle history through 0006 into the temporary directory and adds one
   custom migration. The generated snapshot is unchanged except for the two IDs
   in [the overlay](../scripts/storage-experiment/drizzle/overlay.json).
   The runner checks the assembled history, tests refusal on the populated
   control and reapplies the migration on both candidates. This is an empty
   database experiment, not an upgrade path. The ordinary migration directory
   is unchanged.
3. [Journal](../scripts/storage-experiment/journal.mjs) and
   [native codecs](../scripts/storage-experiment/native). Compression leaves
   source digests and logical offsets over the original bytes. In plaintext,
   views reconstruct matching raw JSON from the journal and let observations
   reuse matching item versions. Non-matches retain their own data. The JSON
   dictionary uses structural samples from the generated control. Its contents
   are embedded in the library, which is needed to read that database.
4. [Encrypted fields](../scripts/storage-experiment/fields.mjs),
   [shared bodies](../scripts/storage-experiment/shared.mjs) and
   [journal references](../scripts/storage-experiment/references.mjs).
   A matching item and observation can share a sealed body with separate key
   envelopes. Eligible unpaired observations reference an authenticated journal
   segment only after an exact byte comparison. The fixture uses disposable keys
   and one owner, not production key custody. The stock encrypted control uses
   its normal filesystem journal; the candidate additionally seals the journal.
5. [Write adapter](../scripts/storage-experiment/writes.mjs) rewrites specific
   repository SQL on the fixture pool only. This depends on SQL shape and
   parameter order. It is not a general storage API. Both candidates narrow
   indexes and replace HNSW with exact search over losslessly encoded vectors.
   Storage savings therefore include a search strategy change, not just
   compression. Large-corpus search latency is unproven.

## Reading the results

One local run, 330,666 input bytes. MB/MB is additional database and allocated
home bytes divided by transcript bytes. The empty baseline is measured after
schema setup. The last ratio also charges the candidate's extra initial space
and all compiled libraries. WAL generated is reported separately, not added to
settled size. Small fixtures amplify page allocation and setup costs.

| Layout            | Before vectors | With vectors | Including setup | Ready (ms) | Journal read (ms) | Field batch (ms) |
| ----------------- | -------------: | -----------: | --------------: | ---------: | ----------------: | ---------------: |
| Plain stock       |          10.80 |        12.46 |           12.46 |       2359 |              1.08 |              n/a |
| Plain compact     |           5.25 |         6.09 |            7.92 |       2553 |              1.60 |              n/a |
| Encrypted stock   |          20.36 |        22.17 |           22.17 |       2991 |              1.51 |            38.02 |
| Encrypted compact |           7.46 |         8.20 |            9.97 |       3760 |              1.68 |            62.41 |

Compact storage was smaller but slower to finish. Compare **readyMs**,
not foregroundMs: only the compact trial returns from foreground work before
Projection. Batch time is the median of three warm full passes in groups of
up to 100 fields. Timing and allocated pages will vary.

The [comparisons](../scripts/storage-experiment/compare.mjs) check 20 plaintext
groups including ordered references, outlines, links and vector bytes. Both
encrypted trials check every field against its own write-time content and
envelope, deny an unrelated user, and compare selected content digests and
vector groups across layouts. The run exercised 92 linked items, 24 encrypted
journal links and 102 shared encrypted bodies. A passing run does not establish
equivalence of all metadata across layouts.

## Boundaries

The main design question is whether the reduced duplication justifies making
journal retention, key lifetime and dependent reads inseparable. A journal
reference is not a fallback to the original transcript. Removing a referenced
segment without detaching its dependants can break reads. The fixture does not
validate concurrent deletion, retention, sharing and revocation, sync, hosted
permissions, key rotation, backup portability, crash recovery, or upgrade and
rollback of populated databases. It does not change ordinary Worker readers.
Only the test API receives the compact filesystem implementation.
