# LCM Summary Retrieval

Embedding chunks remain the search representation of an LCM Summary. Recall
groups matching chunks by authorized Memory Node identity and summary embedding
revision before candidate limits and Global pool admission. The strongest chunk
score ranks the group; additional chunks do not multiply its score or consume
independent evidence slots. Unrelated nodes remain distinct even when their
summary text is identical. Current-repository reservation and retrieval candidate
limits are unchanged.

Each admitted group is authorized and hydrated once. A fully authorized group
returns its complete summary with `summaryRepresentation: "complete_summary"`.
Its primary citation identifies the strongest match; `observedReferences` retains
the matched chunk citations, parent references, and pool provenance. Stale summary
embedding hashes are excluded rather than relabeled with the current revision.

Source selection, ownership, time bounds, and encryption checks still determine
the representation that can be disclosed. A partially selected pending node
returns only its eligible source outline with
`summaryRepresentation: "filtered_sources"`; grouping never upgrades that
outline to unrestricted summary content.

Koed checks each stored text field for its exact encryption placeholder before
combining fields for embedding or reading search results. A summary can quote
the placeholder in ordinary text. Only a field containing the placeholder
itself requires the corresponding encrypted payload.

Each summary search checks source lineage and selects visible parents once
per Memory Node. Global Recall also resolves repository and branch provenance
at this point. PostgreSQL materializes these results for the query and reuses
them across the node's embedding chunks. The next search evaluates current
source eligibility and repository assignments again.

For direct hits on an eligible mixed GGUF and MLX index, Koed selects
one representation per authorized source before applying the result limit.
It prefers complete coverage, then the strongest match, then the current
model on a tie. This prevents different chunk boundaries from duplicating
an event. Each matching excerpt from the chosen representation keeps its
own citation. Koed never combines incomplete sets from different models
or peer artifacts to claim complete coverage.

For fresh and fallback Recall within a Conversation, PostgreSQL starts with
that session's event and message embeddings. Curated Memory candidates still
pass their source selection checks.

The worker can cite a complete summary after seeing its full body inline or
reading all its pages. A summary and its underlying sources retain their own
identities. Earlier complete observations keep their reference indexes while
the worker searches or expands other sources. See [evidence admission](durable-memory-answer.md#complete-evidence-admission).

## Coverage across generations and stores

For Team search and Memory Answer, the score scan and ranked search check
the same current publication, active grants, frozen authorisation boundary,
Search Domain and time window. Only an embedded item with the requested
model, dimensions and Team generation gets a cosine score. A missing vector,
pending job, incompatible generation or undefined cosine marks coverage
incomplete. An inaccessible item has no effect on scores or coverage.

Both endpoints return `semanticRetrievalComplete` in the retrieval metadata.
A false value means that Koed may still provide authorised evidence but
cannot infer absence from an empty result. The diagnostic contains no
excluded source identifiers. The answer worker keeps direct evidence and
citation aliases separate by visibility, revision and generation. It can
still recognise the same authorised excerpt during search and expansion.

The [in-process combiner](../packages/core/src/combined-recall.ts) accepts
independently authorised results for a single request. Callers must verify
the replica mapping, owner, current revision and permitted representation
before handing over a result. The combiner accepts raw cosine similarity for
the same query contract and current Recall policy. It excludes incompatible
scores, including scores adjusted for stage or repository preference.
It selects one whole representation and its citation per logical source
and revision before applying the limit. A missing store must be included as
an unavailable page. Other eligible results remain usable with incomplete
coverage.

The public routes continue to use separate Personal and Team credentials.
The combiner performs no network requests and provides no transfer authority.
See [ADR 0071](adr/0071-embedding-space-compatibility.md#combined-recall).
