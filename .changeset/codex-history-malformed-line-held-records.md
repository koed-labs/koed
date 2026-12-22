---
"@koed-labs/koed": patch
---

Fix Codex history import losing a message without a timestamp when the next line of the transcript is malformed. An assistant answer whose two transcript records have a malformed line between them is no longer stored twice.
