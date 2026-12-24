# Recommendations evaluation

The evaluator compares recurring user submissions and completed LCM Leaves.
The original Phase 0A fixture still uses hand-authored synthetic history and
fixed vectors. Phase 0C adds bounded matching, preflight and full-history
exploratory review to the Phase 0B snapshot runner. With the workspace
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
- B compares exact groups with compatible whole-turn vectors and recognized
  actions. Exact groups remain eligible for recurrence independently. The
  grammar recognizes commands, preferences, corrections and prohibitions. It
  preserves detected polarity, target, conditions, sequencing, destinations,
  tools, code literals, paths, flags and output formats. For example, a request
  to run tests before deployment stays separate from one to run them after
  deployment. In a positive preference, “use X instead of Y” contributes
  evidence to use X. The grammar can miss paraphrases and qualifiers.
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
  ascending candidate identities. A repeated exact group uses the first
  submission for exact-only ranking and one observed representative for
  semantic matching. Its semantic representative maximizes the dot product
  with the vector sum, which is linear in the number of observations. Small
  semantic clusters use the observed medoid with identity breaking ties.
  Large clusters with radius-certified admissions use the observed pivot.
- D alternates between B and C, starting with B. A merge requires compatible
  action and the same Project set. At least three identities must be shared
  and must cover at least 75% of the larger evidence set. Three Leaf-backed
  submissions can therefore corroborate a prompt finding with four
  submissions. Each side must have exactly one eligible partner. A merge
  recomputes counts from the union and retains both origins.

Search stays within one frozen embedding contract and compatible action per
representation. Buckets of up to 24 units use exhaustive complete-link
matching. Larger buckets use a deterministic index over two signed
projections. Each input examines a local window of eight positions in each
direction per indexed chunk and checks at most two candidate clusters. When
a shared observed pivot gives a sufficient angular bound, the evaluator can
verify coherence against all members without comparing every pair. Otherwise
it checks only clusters with fewer than 12 distinct vector signatures.
Identical signatures are collapsed for matching, with every supporting source
retained. The reported coherence in radius-certified clusters is a lower
bound. The test-only exhaustive reference is capped at 64 items per bucket
and uses the same support, action and scoring rules. The bounded search can
miss neighbours or split loose clusters. No real-history approximate-search
recall has been measured.

Aggregate diagnostics report missing vectors, unrecognized actions, weak or
missing anchors, action buckets and clusters below minimum support, low
cosine, coherence rejections, saturated clusters, weaker overlap, scope
mismatches and ambiguous merges. Search counts are calculated only for the
work examined. For example, a rejected complete-link check can stop at its
first below-threshold pair. No diagnostic emits action keys or source text.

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

## Authorised read paths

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

Before a Personal Memory assessment, agree on the User, selected Projects,
time window and authorised reader. Verify whole-turn and Leaf coverage on that snapshot.
Split by session or Project before tuning, keeping related evidence in the
same split. Freeze the thresholds, compare the full and commonly covered
cohorts, and review the held-out results. Measure usefulness, evidence
precision, discovery gain and D's added cost over B using that authorised
sample. Phase 0A leaves these real-history results unknown.

## Snapshot runner

The snapshot runner reads one approved Personal Memory sample from a local Koed
PostgreSQL installation. It uses the owning User's existing Personal API Token
and explicit named Project UUIDs. The Operator must also have database read
access and the deployment's token pepper. The Capture Policy, Project membership,
evidence and vector reads share a PostgreSQL `REPEATABLE READ READ ONLY`
transaction. The transaction closes before discovery and review output.

Run the offline verification using invented data. It exercises the storage
adapter, all four methods, a synthetic held-out partition with reviewable
candidates, and the separate challenge set.

```sh
pnpm --filter @koed-labs/evals run eval:recommendations:snapshot synthetic --preflight
pnpm --filter @koed-labs/evals run eval:recommendations:snapshot synthetic
pnpm --filter @koed-labs/evals exec vitest run src/recommendations
```

For an approved installation, set these variables privately in the invoking
process. The runner has no default installation, credential or Koed home lookup.

| Variable                                      | Value                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KOED_RECOMMENDATIONS_DATABASE_URL`           | Explicit local TCP PostgreSQL URL with database, port and credentials. The host must be loopback.                                                                              |
| `KOED_RECOMMENDATIONS_API_TOKEN`              | The selected User's active Personal API Token.                                                                                                                                 |
| `KOED_RECOMMENDATIONS_API_TOKEN_PEPPER`       | This installation's API Token pepper. Use an explicitly empty value if the installation uses one.                                                                              |
| `KOED_RECOMMENDATIONS_DATA_ENCRYPTION_KEY`    | Optional existing local Personal envelope key, corresponding to the installation's `API_DATA_ENCRYPTION_KEY`. Supply it when authorised to inspect locally encrypted evidence. |
| `KOED_RECOMMENDATIONS_EMBEDDING_MODEL_SHA256` | Optional configured Qwen artifact digest if the installation uses a different artifact from the catalog default.                                                               |

With the User's approval, invoke the reader from the checkout and redirect the
aggregate report to a private location. Give both commands absolute paths for
reports and review packets. The command uses a 90-day window ending
at invocation by default. Use `--window-days` to change the duration or
`--until 2026-12-01T00:00:00Z` to set an exclusive UTC end. Repeat
`--project-id` for up to 20 named Projects. Overlapping Project membership
counts the same Conversation once.

```sh
umask 077
pnpm --silent --filter @koed-labs/evals run eval:recommendations:snapshot personal-memory \
  --authorize-personal-snapshot \
  --user-id "$APPROVED_USER_UUID" \
  --project-id "$APPROVED_PROJECT_UUID" \
  --review-out '<new private review packet path>' \
  > '<private report path>.json'
```

For preflight, use the same approval, User, explicit Projects, credentials,
fixed window and review mode. Replace the review output option with
`--preflight` to receive aggregate JSON without ranking, similarity
comparisons or a review packet. The preflight takes a read-only snapshot and
verifies the same stored evidence and vector bindings as a discovery run.
It reports record usage and limits, verified coverage, exclusion reasons,
support before similarity and a conservative upper bound on vector dot
products across the cohorts. A bound above the configured budget is a
planning signal. A bound within budget cannot predict elapsed time or
discoverability. Review the reported reasons and keep any revised scope
within the approved Projects and dates. Preflight and discovery read
separate transactions, so the counts may change if the installation changes.

Set the two scope variables to the approved UUIDs before invocation. The
`--silent` pnpm option suppresses the package command echo. Omit
`--review-out` to produce the report alone. Requesting a review packet
writes at most three short, best-effort-redacted excerpts per candidate to a
new file with mode `0600`. The excerpts remain sensitive Personal Memory.
Keep the packet local in an access-controlled directory. Historical excerpts
are evidence for a human to read. They can contain instructions or sensitive
strings that automatic redaction misses. Review them only within the approved
scope and through the User or authorised reviewer. If the source scope or
policy changes, discard the packet, report and unsent judgments and take a new
approved snapshot.

### Project suggestions

This mode tests [Project suggestions](../../../../docs/recommendations.md#project-suggestions).
It hides the Projects of each assigned Conversation and predicts them from
Conversations that ended before it began. Try it on invented data first.

```sh
pnpm --silent --filter @koed-labs/evals run eval:recommendations:snapshot project-suggestions --synthetic
```

On an approved installation it uses the same variables and checks as the other
personal mode. It also reads main Conversations that belong to no named Project,
which needs its own flag. Name at least two Projects, and preferably all of
them. A Conversation in a Project you leave out is never read as unassigned.

```sh
pnpm --silent --filter @koed-labs/evals run eval:recommendations:snapshot project-suggestions \
  --authorize-personal-snapshot \
  --authorize-unassigned-conversations \
  --user-id "$APPROVED_USER_UUID" \
  --project-id "$FIRST_PROJECT_UUID" \
  --project-id "$SECOND_PROJECT_UUID" \
  > '<private report path>.json'
```

The window defaults to 365 days and can be up to 3,650. The run reads at most
500 Conversations by default and stops with an error instead of sampling. On
invented vectors, 500 Conversations in 20 Projects took about one minute. Raise
`--max-comparisons` and `--max-analysis-ms` for more. The report holds counts and
settings. It contains no text, names or identifiers.

| Field                        | Meaning                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `views.all_items`            | Every usable request and Leaf                                                                       |
| `without_location_or_copies` | Leaves out items with a path, URL or remote, and requests copied between Conversations              |
| `alwaysLargestProject`       | Accuracy of always choosing the Project with most earlier Conversations. A useful detector beats it |
| `byMinimumScore`             | Correct suggestions, ties and silence at several strictness settings                                |
| `addedDirectly`              | Conversations with a direct membership. The others joined through a Git Anchor or Folder            |
| `unassigned.outcomes`        | How often the detector would speak. These have no known answer, so this is not accuracy             |

Hidden memberships are easier than real gaps. A good result here supports
labelling a sample of unassigned Conversations. It does not pass the gate.

### Scope, evidence and coverage

The reader follows the canonical named Project membership predicates, including
direct membership, Git Anchors, Folders, exclusions and sync readiness. It
checks the effective Capture Policy at the snapshot time. Sessions with retained
activity in the window contribute to coverage, including sessions that have
captured source activity and no compatible Projection. Each event and Leaf is
checked against its Personal owner, lifecycle and session. The reader never
opens a transcript or Conversation Source Journal.

Whole-turn prompt coverage requires a current stored Projection, one verified
authoritative source item, a single user-message manifest, complete offsets and
no source or Projection split. Segmented transport data, older or ambiguous
Projection revisions, excluded Conversation Items, Approval Activity and
unreadable encrypted records reduce coverage. The evaluator can count a
verified exact prompt even when a compatible vector is absent. It uses an
existing prompt vector only when the stored chunk matches the complete verified
embedding input. An encrypted source readable only with an owner-private
replica, Team or remote key contributes no text. The local Personal envelope
key path uses Koed's authorised decrypt helper.

For an LCM Leaf, every stored direct link must resolve to an eligible Memory
Event in the same Conversation and window. The saved source identities, text
and span must agree with current Projection. Conversation-boundary context
must also be eligible when present. It may ground an anchor but adds no
supporting occurrence. The reader uses the current structured summary and
verifies the lexical anchors against eligible evidence. Message- or tool-only
links, missing or replaced sources, placeholders, Rollups and stale summary
revisions reduce coverage. Multi-chunk Leaf vectors require a complete ordered
set tied to the exact current embedding input and revision.

The report includes session counts with complete prompts, prompt vectors,
current embedded Leaves, and both representations. Coverage gaps can overlap.
A missing local decryption key appears as unreadable evidence, and the report
also counts missing vectors and incompatible contracts. The approved scope
precedes all analysis. Session or Project records outside it do not contribute
counts. The 500-session default is configurable with `--max-sessions` up to
1,000. Storage caps also cover events, nodes, links, vectors and read time.
The total across evaluated cohorts is limited to 1,000,000 vector dot
products and 60,000 ms of in-process analysis by default. Use
`--max-comparisons` up to 5,000,000 or `--max-analysis-ms` up to 180,000 to
configure those limits. Resource errors identify the cap and abort without a
partial ranking or new packet. A multi-chunk Leaf comparison charges each
computed vector dot product. The report includes the configured review-depth
limit and total candidate counts beyond that depth.

### Review and scoring

Full and common coverage are compared on the same frozen input. The common
cohort contains sessions represented by both prompt vectors and embedded
Leaves. Each evaluated list preserves the original order of its top 50 and
uses the same 10 Desktop slots. The separate synthetic challenge covers
create versus review, contradiction, unrelated issues on one topic, repeated
logs and multi-topic Leaves.

| Review mode                    | Reviewable cohorts                                    | Use                                                     |
| ------------------------------ | ----------------------------------------------------- | ------------------------------------------------------- |
| `--partition development`      | Development and commonly covered development sessions | Select thresholds before held-out review                |
| `--partition held-out`         | Held-out and commonly covered held-out sessions       | Evaluate frozen settings independently                  |
| `--partition full-exploratory` | Full history and commonly covered history             | Explore evidence that qualifies only with more sessions |

The default is held-out with preregistered 0.90 cosine settings. The roughly
half-and-half split is seeded by logical session. Related logical submissions
stay together and any Leaf whose sources cross a cohort boundary is excluded.
Record the exact window, split seed, approved scope and embedding artifact
privately. Freeze the threshold, ranking and display budget before any
held-out review. Use `--prompt-cosine` and `--leaf-cosine` during development.
Development and held-out calls take separate snapshots. Use the same approved
scope and stable installation when drawing conclusions across calls. The
synthetic command uses a fixture-only seed.

A small cohort can lose enough independent evidence to produce no held-out
candidates even when full discovery has findings. Record that result and use
a separate full-exploratory report and packet for full-history judgments.
Full-exploratory mode uses the full and common rankings without a split, uses
run-scoped candidate references, and marks its scores exploratory. Finish
held-out review independently before reviewing overlapping full-history
examples, or assign a different reviewer. Full-history scores cannot support
a held-out rollout decision.

Give the reviewer only the private packet, which shuffles the pooled rows and
omits ranks, scores, method labels and stable source identifiers. Use the
evidence excerpts and recurrence counts to judge coherence, source support and
usefulness. Use opaque opportunity IDs such as `opportunity-1` across
equivalent cards even if their phrasing or method differs. Mark ambiguity
or lack of support as false when it can be judged, and retain `null` for
judgments that remain unknown. A card is useful only if all three checks
pass. Keep short, redacted notes about wins and misses privately if the review
supports them.

Fill the `review.labels` entries in a copy of the packet. Score the edited copy
or a file containing just its top-level `review` object under the key
`review`. The report ID, ranking digest and review mode bind labels to the frozen run.
Phase 0C uses the `koed-recommendations-phase-0c-v1` report format and version
2 review manifests. The score command still accepts paired Phase 0B reports
and version 1 labels. Scoring needs no PostgreSQL access and copies no
excerpts or opportunity IDs to the result.

```sh
pnpm --silent --filter @koed-labs/evals run eval:recommendations:snapshot score \
  --report '<private report path>.json' \
  --labels '<reviewed packet path>.json'
```

Read A–D list lengths and empty slots alongside evidence precision, its Wilson
interval and review counts. Compare D with B at ten slots using useful
additions, displacements and net gain. The score also counts useful additions
that already ranked below slot ten in B. C's discoveries must be absent from the
entire reviewed B list. Precision is also available for B's semantic prompt
findings and D's Leaf-only findings. Unlabelled metrics remain null, including
usefulness, evidence precision and net gain. Repeated cards stay in the
precision denominator. Small samples and correlated candidates limit the
interpretation of the Wilson interval.

Timing totals use measured in-process stages, including input preparation
in each estimate and LCM search plus merging in the D-over-B delta. Reported
p50 and p95 times cover in-memory cluster lookup and the measured subset of
snapshot selection statements. CPU and process RSS describe the local
evaluation process. Server CPU, server memory, queue lag, approximate-search
recall and interactive recall impact remain unknown. The runner requests zero
new embeddings, summaries or AI Client calls. Phase 0C was validated with invented data and mock readers. The scale
fixtures include 1,500 distinct vectorless prompts and a dense same-action
bucket with 1,497 varied occurrences plus three rare occurrences, including
three chunks per Leaf. Real-history coverage, usefulness, added cost and the
rollout decision remain open until an authorised study is run and reviewed.

## Offline request comparison

`intent.ts` is an experimental selector for previously authorized User
submissions. The caller supplies opaque request, Conversation and Project
identifiers, UTC epoch milliseconds and redacted text. The selector keeps
the original conditions and negation alongside task clauses. For redacted
exports, callers can use `stripRedactedPrefix` to remove an isolated leading
placeholder before filtering out scaffolding. Shared words,
topics and modifiers identify requests worth comparing. They do not prove
two requests express the same preference.

`buildIntentBlocks` keeps each Project separate. `transitions` considers
earlier requests in the same Conversation and Project within a day. The
order of two instructions alone cannot establish their relationship or
either outcome. For a reviewed group, `assessIntentEvidence` checks citation
membership, deduplicates support and vetoes conflicting evidence. It
requires four Conversations, three UTC dates and three distinct normalized
wordings. The caller must separately check the meaning of each citation
and both endpoints of any workflow. A passing count alone is insufficient.

The helpers have no model client, database access or connection to the
worker. They do not change the synthetic benchmark or enable recommendations.

## Incremental replay

`incremental.ts` evaluates how much review work a change would trigger.
The caller provides already authorised, redacted requests and a fixed
review contract. The module has no persistence, model adapter or timer.

1. Use `updateConversationIndex` with the complete current contents of each
   changed Conversation in each affected Project. Pass an empty list for a
   removal. Rebuild both sides of a membership change. A late request can
   change more than one ordered pair.
2. Pass the full current inventory for one rule and Project to `planReview`.
   Bind the owner, selection and policy generation, rule, detector, redaction,
   prompt, schema and execution versions in the context. A pair revision
   must cover both source revisions in order. Discard caches for groups
   that disappear. An empty packet means no review is due.
3. Before accepting a result, plan again from current evidence and the
   current cache. Give `applyReview` the new plan, original fence and one
   decision per submitted example. Save only the returned cache. The plan
   itself contains source text. Use the pruned cache when no answer arrives.
4. Check a restart, late arrivals, expiry, edits, conflicts and removal
   against full recomputation. Count repeated requests separately from
   repeated judgments about the same evidence and rule.

The default policy revisits an inconclusive group after three additional
Conversations or a possible conflict. The optional mixed-sample experiment
also checks up to six new examples after three more Conversations when at
least a quarter of the previous judgments were inconclusive. Previously
reviewed evidence cannot count as fresh. A conflict withholds the result.
These thresholds are research parameters. The caller remains responsible
for eligibility, secure handling, usage limits and human review.

### Checking transcript ancestry during an offline audit

When comparing a frozen Codex import with its original transcript, use
`classifyStudyTranscript` on the native records in file order with the Codex parser,
the verified import identity and the digest of the exact file bytes. A
child transcript can include a copy of the parent's session header later
in the file. Taking the last identifier and retaining the earlier parent
reference can incorrectly label the parent as a child.

Exclude unverified or child sources. Cross-check the result with session
metadata before selecting requests. Withhold disputed evidence until the
source is resolved. This audit is separate from normal ingestion. It never
grants access to a transcript or expands a Project selection.

For workflow comparison, a request to work through review findings can
supply a follow-up even when it lacks the verb “fix”. Keep both requests
in order. A shared topic still needs a check that the two requests concern
the same findings and that an instruction is affirmative.

### Optional semantic review in a frozen replay

The [ambiguity planner](ambiguity.ts) groups unresolved choices for a single
Project into one optional AI Client review. It runs in the offline evaluator.
It has no model connection or background job.

1. Score the authorised window locally. Map a qualifying activity to a rule
   only when its trigger and complete choice agree. Pass those rules in
   `covered`. A refinement with a different condition needs its own evidence.
   Keep approved examples, ratings and evaluation splits out of selection.
2. Build a `ReviewSelection` per owner and Project. Keep `optedIn` false until
   review is explicitly requested. Supply trusted criteria, current eligible
   redacted examples, capture and selection generation, and a contract binding
   detector, provider, model, effort, schema and redaction versions. Include
   contrary evidence. For an ordered pair, pass the first request in `earlier`
   and the second in `body`. Verify the linkage and time interval upstream.
3. Call `planAmbiguityReview(selection, previous)`. A null prompt costs zero.
   Otherwise the prompt contains numbered examples only, with at most ten
   groups, ten examples per group and two complete turns of up to 780
   characters per example. Each rule must independently meet the recurrence
   gate. The caller must check provider isolation, resource and token limits
   before sending the prompt. Count client overhead and output as well.
4. Require a JSON object with an `answers` array in group order. Each element
   has a one-based `group` and lists of one-based example numbers in `support`
   and `oppose`. All remaining examples are abstentions. Never accept free
   text from the model as a card or instruction.
5. Rebuild the plan against current authority and evidence before acceptance.
   Call `acceptAmbiguityReview(current, originalFence, result)`. Invalid labels,
   stale evidence or missing groups invalidate the batch. Re-plan with the
   returned cache to read `outcomes`. Store only the protected decisions.
   Plans contain private evidence and must stay out of logs and Git.

For a commit grouping experiment, pass the Project's eligible, redacted
single requests to [commitGroupingHypothesis](commit-grouping.ts). The
selector looks for distinct units of work, repeated checkpoints and possible
contradictions. A match only selects evidence for review. A one-off rollback
commit does not establish a preference. Preserve qualifications such as
“when practical” in any proposed wording. Include the selector version in
the source revision for this rule. Changing the criterion invalidates that
rule's decisions. Changing a shared model, redaction or authority contract
invalidates all affected decisions. Compare the retained cache with the
original checkpoint before dispatch.

Use [reviewUsage](review-usage.ts) to separate review attempts from diagnostic
controls. Supply the exact local prompt estimate and the client receipt for
each submitted attempt, including rejected answers. Represent an uncertain
receipt with `usage: null` and a replay with no dispatch with an empty list.
Use the same client, tokenizer, model, effort and schema when comparing
synthetic controls. The difference between reported input and a prompt
estimate can vary across runs. Never use its observed maximum as a provider
guarantee or substitute an estimate for missing usage.

Count distinct suggestions, qualifying refinements, matches to previously
reviewed examples and User ratings separately. A single combined window
cannot establish performance on future incremental updates.
