---
"@koed-labs/koed": patch
---

Keep Claude historical import moving when a record exceeds the journal's 16 MiB segment limit or the API cannot import it from the journal. Koed skips that source component, logs the reason, and continues importing the Conversation's other components and later Conversations. The Conversation stays open until its other components finish. If Koed stops during the skip, the next import pass resumes it.
