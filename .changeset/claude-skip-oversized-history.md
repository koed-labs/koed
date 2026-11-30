---
"@koed-labs/koed": patch
---

Keep Claude historical import moving when the API cannot import a record from the journal. Koed skips that source component, logs the reason, and continues importing the Conversation's other components. The Conversation stays open until those components finish. If Koed stops during the skip, the next import pass resumes it.
