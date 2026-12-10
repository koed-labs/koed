---
"@koed-labs/koed": patch
---

Give the Codex app-server more time to start and retry a timed-out handshake once before submitting any model work. This helps local workers recover from slow startup without retrying model turns.
