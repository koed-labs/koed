---
"@koed-labs/server": minor
---

Fresh installs on Apple silicon running macOS 26 or later now default to Swift MLX when Metal, model and inference checks pass. Desktop shows MLX and CPU download sizes. Existing installs keep their current engine. You can switch between MLX and GGUF on CPU or Metal from Desktop or the CLI without re-embedding verified local memories. Koed checks compatibility before each switch. Personal Device Sync checks signed peer results separately.
