---
"@koed-labs/koed": patch
---

Keep historical import moving while a captured AI Client turn is still open. A turn waiting for its completion signal could hold the oldest place in the historical Projection queue and stop a larger later turn from ever being admitted, so history stalled until the turn ended. The first turn that can progress is now admitted too. In a busy first run, Home became ready in under 2 minutes instead of over 6.
