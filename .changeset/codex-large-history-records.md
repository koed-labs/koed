---
"@koed-labs/koed": patch
---

Keep Codex historical import moving when a subagent starts with a large copy of its parent's history or a tool returns a large result. Koed sends large records alone when they fit and reduces batch size when the API rejects an upload as too large. If even the smallest batch is too large, Koed skips that source, logs `historical_record_exceeds_batch_limit`, and continues with later Conversations. Interrupted skips resume on the next import pass.
