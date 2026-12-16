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

## Offline recommendations evaluation

The recommendation evaluator can compare existing Personal prompt and LCM
Leaf embeddings against one approved local snapshot. It reads through a read-only database
transaction, checks the User's Personal API Token, current Capture Policy and
canonical named Project membership, and verifies source, lineage, revision and
existing embedding provenance. It uses the same Leaf summary embedding input
format as recall. Phase 0C adds bounded matching, resource and coverage
preflight, and separate held-out and full-history exploratory review. See the
[snapshot runner](../packages/evals/src/recommendations/README.md#snapshot-runner)
for scope, coverage limits and local review.

The [Personal recommendations pilot](recommendations.md#running-the-local-pilot)
uses complete projected User requests. It schedules no summaries, embeddings
or model work. The offline evaluator can also assess existing LCM Leaves.
