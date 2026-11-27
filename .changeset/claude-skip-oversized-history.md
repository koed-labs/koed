---
"@koed-labs/koed": patch
---

Keep Claude historical import moving when one record is too large to import. Before, the import retried the same Conversation every second and every later Conversation waited behind it. Now that source is skipped and logged, the Conversation's other components still import, and the import moves on.
