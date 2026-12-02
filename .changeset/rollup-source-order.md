---
"@koed-labs/koed": patch
---

Keep summary rollups in conversation order. Leaf summaries created in the same compaction share a creation time, so a rollup could take non-adjacent leaves and present them out of order. Rollups now select and order their leaves by the source time each leaf covers. This mostly affected historical import, which compacts a long conversation into many leaves at once.
