# Recommendations evaluation

Phase 0A compares recurring user submissions and completed LCM Leaves using
hand-authored synthetic history and fixed vectors. With the workspace
development dependencies installed, run from the repository root.

```sh
pnpm --filter @koed-labs/evals run eval:recommendations
pnpm --filter @koed-labs/evals run typecheck
pnpm --filter @koed-labs/evals exec vitest run src/recommendations
```

The first command prints versioned JSON to stdout. It uses the built-in fixture
and takes no arguments. It needs only the workspace tooling and Node.js.
In a checkout with working installed dependencies where pnpm 11 attempts to
reinstall them before running a script, insert
`--config.verify-deps-before-run=false` immediately after `pnpm`.

## Reading the report

| Run            | What the fixture should produce                             |
| -------------- | ----------------------------------------------------------- |
| A · Exact      | One release-notes request                                   |
| B · Prompts    | Release notes and pull request preparation                  |
| C · LCM Leaves | Pull request preparation and a migration ordering problem   |
| D · Combined   | Three candidates, one from each origin alone and one shared |

B and C each cite the same three logical user submissions for pull request
preparation. D retains the three Leaf-to-Memory-Event links alongside the three prompt
references. They represent three distinct submissions in three sessions. D's
migration problem has three supporting sessions and zero repeated requests.
The three release-notes submissions qualify without any LCM Leaves.

`coverage` gives counts and fractions over admitted sessions. The window
includes its start and excludes its end. Project membership is evaluated
against the selected Projects after Personal Memory eligibility. Exclusion
counters describe failed eligibility checks or representation gaps and may
overlap. For example, a stale chunk increments its own counter, and a Leaf
with no usable current chunks increments the Leaf counter. The full ranked
lists are truncated to 50 for review. `displayedCount` applies the same
10-slot budget to each run. The overlap section includes D with the order
reversed as a sensitivity check.

Reports contain ordinal references scoped to a sample for candidates,
sessions, Projects, events, logical submissions, Leaves and revisions. The
fixture and typed in-memory results retain the corresponding source details.
The ordinal references remain reproducible for the same sample. In a later
approved local review, keep the source mapping with the frozen snapshot and
exclude it from any shared report. Report output omits source text, summary
content, fingerprints, vectors, contract names and account identifiers.

## Matching and ranking

- A normalizes complete submissions using NFC, LF line endings and outer
  whitespace, then fingerprints with SHA-256. It preserves case, punctuation,
  negation, identifiers and internal formatting. It deduplicates records by
  logical submission and retains separate submissions with the same text.
  The input adapter supplies any reliably recovered complete text. The
  evaluator skips ambiguous records and does not stitch overlapping chunks.
- B compares exact groups using one observed representative with a compatible
  whole-turn vector when one is available. Exact groups with no usable vector
  remain eligible. Each semantic group requires at least 0.90 cosine
  similarity across all group members and compatible action evidence. A
  deterministic grammar checks verb and target, including separate actions
  for preparing, opening and reviewing a pull request. Detected explicit
  negation, conditions, code literals, paths, flags and output formats
  constrain matches. The rules can miss paraphrases or meaningful qualifiers.
- C uses completed Leaves with a structured summary, current compatible
  embeddings and fully resolved permitted source links. It takes the strongest
  current chunk match per node pair with a 0.90 cosine threshold. Session count
  uses distinct sessions. Same-session comparisons check coherence without
  adding session support. Lexical anchors locate excerpts. An excerpt must
  indicate a compatible user request or a grounded problem phrase, such as an
  explicit timeout or ordering failure. A shared term alone gives no support.
  Evidence selection takes up to three distinct identities per Leaf and action.
- Requests require three distinct logical submissions across at least two
  sessions. Problems require three independent sessions. User-authored
  submissions support requests. Problem evidence counts affected sessions and
  adds no request submissions. Every displayed row is a provisional candidate
  until reviewed.
- A and B rank by the weighted recurrence, repeated token volume, session
  diversity, coherence and recency settings in the report. Volume subtracts
  the representative's tokens. It uses the supplied counts when available and
  otherwise estimates from one token per four characters, rounded up.
  Recency is the fraction of the window elapsed at the latest evidence time.
  Boilerplate ranks after other candidates. C ranks by distinct sessions,
  minimum cross-session cosine and latest evidence. Equal scores use
  ascending candidate identities. Stable representatives maximize the sum of
  pairwise similarities, with identity breaking ties.
- D alternates between B and C, starting with B. It merges a one-to-one pair
  only when its action and complete set of supporting source identities match.
  Ambiguous pairs remain separate. A merge recomputes counts from the union
  of evidence and retains both origins.

These settings test the evaluator's mechanics. The grammar and fixed vectors
provide no estimate of fit on real history.

## Review template

The report emits a blank `reviewTemplate` with one row per distinct ranked
candidate. Freeze ranks before reviewing. Give a reviewer the candidate
reference and a few permitted excerpts from different sessions. Shuffle the
pooled review rows and hide method and cosine where practical.

| Field                 | How to fill it                                                          |
| --------------------- | ----------------------------------------------------------------------- |
| `candidateId`         | Keep the candidate reference from the frozen report.                    |
| `commonOpportunityId` | Use the same review-local ID for equivalent opportunities across runs.  |
| `coherentClaim`       | Mark whether the candidate describes one coherent request or problem.   |
| `sourceSupport`       | Mark whether distinct cited sources support the claim.                  |
| `useful`              | Mark whether the User would save, reuse or investigate the improvement. |

Leave unknown judgments as `null`. The separate `scoreReviews` function
takes frozen ranked IDs and completed review labels. Usefulness requires all
three judgments to pass. It counts each useful opportunity once. Evidence
precision divides coherent, supported cards by reviewed cards and retains
duplicate cards in the denominator. Net gain at ten compares useful additions
and displacements using common opportunity IDs. It remains unknown when the
relevant displayed opportunities or judgments are missing. The separately
labelled scorer fixture exercises three additions, two displacements and a net
gain of one. The discovery fixture carries no usefulness labels.

## Phase 0B readiness

There are existing authorised read paths for Personal Memory evidence. The
authenticated graph event and node reads expose owner-scoped references, times
and authorised representations. A Personal API Token can use
`GET /v1/memory/nodes/:nodeId/expand`. Its repository implementation applies
owner, Personal visibility, deletion, Projection eligibility, Project/session
selection and time bounds, then decrypts authorised Memory Events through the
configured provider. An expansion can return a filtered subset. Compare
resolved sources against the complete direct Leaf lineage before treating a
Leaf as fully in scope. The graph export is bounded, includes invalidated
records for export purposes and does not supply evaluation vectors.
See the [graph routes](../../../../apps/api/src/memory/graph-routes.ts) and
[repository](../../../../packages/db/src/repository.ts).

The internal `resolvePersonalEmbeddingArtifact` reader can return existing
Personal vectors for a known source-content hash and full compatible embedding
contract. Its API wrapper serves enrolled sync devices for the matching target
deployment. This path does not enumerate the approved sample or prove that a
vector belongs to the chosen source and current revision. No existing read
route was identified that provides the full authorised and frozen sample with
those bindings. Phase 0B needs an approved read-only local snapshot adapter
that composes the authorised reads and binds each stored vector to an
independently verified source and revision. A direct table join cannot supply
permission. See the [replication route](../../../../apps/api/src/source-replication/routes.ts)
and [summary retrieval contract](../../../../docs/summary-retrieval.md).

The smallest sample needs these fields.

- One User's authorised Personal scope, named Project memberships and date
  window. Use stable logical session identifiers within the snapshot,
  especially when deduplicating Personal device replicas.
- Per source, its Memory Event ID, canonical session, actor and eligible
  representation, source occurrence time, logical submission ID, and applicable
  visibility, Capture Policy, retention and deletion state. Use complete
  permitted user text and optional token count and whole-turn vector.
- Per Leaf, its Memory Node ID, session and source span, completion and
  invalidation state, direct Memory Event links, structured lexical anchors
  and current summary embedding revision. Verify the lineage is complete.
- Per vector, its authorised source or node, source generation or content
  hash, revision and chunk position/count, model artifact, dimensions,
  embedding version, tokenizer, input transform, pooling and normalization.
  Treat missing or incompatible contract fields as coverage gaps.

Projection metadata can carry `logicalSourceId`, `logicalSourceIds`,
`semanticItemManifest`, and `sourceChunkIndex`/`sourceChunkCount`. Long items
can be split with 100 tokens of overlap. The manifest's split offsets refer to
each chunk and cannot safely reconstruct missing original bytes. An eligible
single chunk also needs proof that it represents exactly one complete User
submission with injected context removed. For example, validate the source
manifest and role, then use a complete authorised source if available. Whole
prompt coverage drops if the available representation is filtered, ambiguous,
unreadable or retained only through a separately authorised capability.
Embedding chunking happens separately. The worker splits long inputs into
transport segments, and stores a source's returned embedding chunks with
their chunk indices and input provenance. A single embedding chunk alone
does not establish that it covers the original user turn.
See [Projection](../../../../packages/db/src/conversation-semantic-projection.ts)
and the [embedding workflow](../../../../apps/worker/src/embedding-workflow.ts).

LCM Leaf compaction groups by session, event and token thresholds. The fresh
tail and finalization or forced processing affect which sessions have
completed Leaves. `memory_node_sources` can refer to Memory Events, messages
or tool events. The evaluator requires links resolved to authorised Memory
Events. Verify actor, session, source span, node completion, encrypted source
availability, exact anchor grounding and every link for the selected snapshot.
Reject unresolved, message-only or tool-only links unless the approved reader
can establish their eligible Memory Event provenance. Current summary
embeddings must match the node's current revision through the retrieval
source-hash check. See [database schema](../../../../packages/db/src/schema.ts),
the [structured summary contract](../../../../packages/core/src/lcm-summary-contract.ts)
and the [repository](../../../../packages/db/src/repository.ts).

Before Phase 0B, agree on the User, selected Projects, time window and
authorised reader. Verify whole-turn and Leaf coverage on that snapshot.
Split by session or Project before tuning, keeping related evidence in the
same split. Freeze the thresholds, compare the full and commonly covered
cohorts, and review the held-out results. Measure usefulness, evidence
precision, discovery gain and D's added cost over B using that authorised
sample. Phase 0A leaves these real-history results unknown.
