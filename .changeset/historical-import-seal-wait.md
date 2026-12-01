---
"@koed-labs/koed": patch
---

Keep historical import moving while a captured AI Client turn is still open. Koed schedules a follow-up pass when it first marks a historical turn as waiting for its end signal. A later user prompt can close a waiting assistant turn in the same Conversation while unrelated Conversations continue to make progress.
