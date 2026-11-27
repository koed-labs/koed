---
"@koed-labs/koed": patch
---

Capture Codex Conversations whose first message has a large inline image. The history metadata check no longer rejects such a Conversation with `codex_history_response_oversized` when Codex returns its first page successfully, because Koed does not use that page's content.
