---
"@koed-labs/mcp-server": patch
---

Keep integration-supplied Conversation context out of the Memory Answer tool schema. A partial context hint no longer blocks recall when the integration already identifies the Conversation; conflicting identities still fail.
