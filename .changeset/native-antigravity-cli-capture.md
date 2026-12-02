---
"@koed-labs/koed": minor
---

Connect the native Antigravity CLI and standalone Antigravity App to Koed's Personal Memory. Each optional integration registers Koed's MCP Server and captures eligible new Conversations after separate consent. Connecting does not import older Conversations. Users can opt into Historical Import separately for either client. Koed pauses historical work when it cannot verify that the Capture Policy allows it. Koed does not bundle either client.

For live Capture, Koed checks all observed Folders and keeps the same Conversation when its mount set changes between requests. A new Conversation can look up its recorded Project on the first turn without retaining unfinished messages.

An explicitly configured Antigravity Memory Model can synthesize cited Memory Answers using Koed's scoped first-pass evidence and the same follow-up retrieval tools as other Memory Models. It can also handle LCM Summaries, session titles and Curated Memory reviews. The default model is unchanged.

Floating Kin can show captured activity and authorized previews from both Antigravity clients. It can summarize that evidence with an explicitly assigned Antigravity CLI Memory Model. Capture does not infer that an Antigravity turn is still running.
