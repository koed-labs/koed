---
"@koed-labs/koed": patch
---

Existing Mac installations can switch from GGUF to MLX without re-embedding memories created before Koed recorded the processing contract. Koed checks the stored Qwen3 model, sources, chunks and vectors before reusing them locally. Personal Device Sync permissions stay unchanged.
