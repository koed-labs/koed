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

For Global leaf search, PostgreSQL checks approval activity against each
referenced Memory Event when resolving repository provenance. Global raw
fallback resolves provenance after selecting candidates when there is no
current-repository pool. It can return eligible standalone Memory Events
even when there are no eligible Captured Sessions. Global and Project raw
fallback look up Memory Event and message links separately on these optimized
paths. Project raw fallback checks which Captured Sessions belong to the
selected scope once per query.
When a selected raw source links to several Memory Nodes, Recall uses the
original candidate query to keep the existing primary citation. The raw
stage reports the second query's elapsed time as `candidateRetryDurationMs`.
That time is included in the stage duration.
PostgreSQL uses an index of Conversation items that carry approval metadata
when it checks whether a source links to approval activity.

Personal searches across all stages run raw fallback alongside the primary
searches. Scoped leaf search starts as soon as its authorized rollup parents
are available, including during a score scan. Once the primary stages fill
the requested limit after filtering
and deduplication, Recall cancels raw fallback if it is still running. The
stage diagnostics record the cancellation. Score scans collect raw fallback
counts for routing, and a request for raw fallback runs that stage directly.

For fresh and fallback Recall within a Conversation, PostgreSQL starts with
that session's event and message embeddings. Curated Memory candidates still
pass their source selection checks.

An Evidence Bundle counts a complete summary once and charges its actual
delivered tokens once. Complete summaries must not be silently shortened to an
ordinary search preview. If one cannot fit the existing evidence budget, the
Memory Answer worker reports the oversized evidence condition and retains a
supported follow-up path without increasing the budget.

Follow-up searches and explicit source expansions give their requested sources
priority over earlier working-set summaries. Omitted-source navigation lets
the helper narrow another authorized expansion. Unseen text remains ineligible
for selection.
Previously observed summaries retain their stable references for explicit final
selection. See [evidence admission](durable-memory-answer.md#complete-evidence-admission)
for serialization accounting, omission reporting and unchanged access limits.
