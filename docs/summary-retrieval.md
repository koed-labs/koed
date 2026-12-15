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

## Raw fallback and cancellation

Raw fallback searches the original events and messages. A Personal search
across all stages starts this work alongside the primary searches. Scoped
leaf search starts when the parent summaries become available. A score scan
needs fallback counts to select stages. An explicit request for raw fallback
also waits for that stage.

Once enough distinct primary results qualify, Koed returns them and cancels
any pending fallback. The stage records `cancelled: true`. Its duration ends
at the cancellation request. It excludes background cleanup. If the primary
results fall short, Koed waits for fallback and reports any error.

A timeout alone cannot tell when the primary results are ready. Koed uses
a read-only transaction and a unique name for each cancellable database read.
A separate connection asks PostgreSQL to stop that read with
`pg_cancel_backend`. The name and backend ID identify the active read.

A connection pool lets requests reuse database connections. Koed opens up to
two extra control connections per pool so cancellation can run when the pool
is full. Allow for these connections when sizing PostgreSQL. Koed waits for
cancellation and rollback before it reuses a connection. If both control
slots are busy or cancellation fails, Koed discards the affected connection.

## Approval index during upgrades

Migration `0007_recall_approval_item_index.sql` builds an index on
`conversation_items`. PostgreSQL blocks writes to this table while it builds
the index and holds the lock until the transaction ends. Schedule the upgrade
during a quiet period if capture or history import uses this table.

On a local PostgreSQL 17 copy with 39,162 rows, five index builds took
204 to 491 ms. The median was 207 ms. These times exclude the wait for a lock
and the rest of the migration. Larger databases or concurrent writes can
extend the interruption.

## Evidence delivery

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
