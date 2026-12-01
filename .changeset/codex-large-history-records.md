---
"@koed-labs/koed": patch
---

Codex historical import retries smaller batches when an upload is too large and uses a journal range if the smallest batch still fails. If the API also rejects the range, Koed logs `historical_record_exceeds_batch_limit`, skips the source, and continues with later Conversations. Interrupted skips resume on the next pass. A slow initial journal read leaves time to parse the first record, and further look-ahead shares one deadline.
