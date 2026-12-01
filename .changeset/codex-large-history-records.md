---
"@koed-labs/koed": patch
---

Codex historical import uses the journal for records that exceed batch limits. If the API rejects an item upload as too large, Koed retries a smaller batch. If the smallest batch still fails, Koed logs `historical_record_exceeds_batch_limit`, skips that source, and continues with later Conversations. Interrupted skips resume on the next pass. The parser also checks its deadline as it reads ahead to resolve undated records.
