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

For fresh and fallback Recall within a Conversation, PostgreSQL starts with
that session's event and message embeddings. Curated Memory candidates still
pass their source selection checks.

The worker can cite a complete summary after seeing its full body inline or
reading all its pages. A summary and its underlying sources retain their own
identities. Earlier complete observations keep their reference indexes while
the worker searches or expands other sources. See [evidence admission](durable-memory-answer.md#complete-evidence-admission).
