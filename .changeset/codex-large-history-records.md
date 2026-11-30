---
"@koed-labs/koed": patch
---

Stop skipping whole Codex Conversations during historical import because of one large record. A Codex subagent starts with a compacted copy of its parent's history, often over 1 MB, and a large tool output can exceed the batch limit too. The importer now sends such a record in a batch of its own, up to the 4 MB the API accepts. A Conversation that is still skipped is now logged with `historical_record_exceeds_batch_limit`. Interrupted skips resume on the next import pass.
