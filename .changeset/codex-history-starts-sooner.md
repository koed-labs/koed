---
"@koed-labs/koed": patch
---

Start Codex historical import sooner on first run. The selection no longer waits for the watcher to read every transcript. It is frozen once every transcript modified in the last 30 days has been read, while the full scan continues for live capture. On a machine with 3,387 Codex transcripts, Home became ready 59 seconds after startup instead of 2 minutes 39 seconds.
