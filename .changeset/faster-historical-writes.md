---
"@koed-labs/koed": patch
---

Speed up Historical Import with larger batches, fewer repeated reads during Codex imports, and grouped Projection updates and local embedding and compaction jobs. Existing batch overrides still apply.

Bundled-local PostgreSQL connections now use LZ4 when supported and not otherwise configured. This can modestly reduce storage and Projection time. Physical backups containing LZ4 data require a PostgreSQL build with LZ4 support.
