# Antigravity CLI Integration

Install the official Antigravity CLI separately and sign in through Google in
the CLI. Koed does not bundle the executable or store Google's credentials.
Use Antigravity CLI 1.5.21 or newer, on the same native Linux/WSL or macOS system
as Koed. Use the separate [Antigravity App integration](antigravity-app-integration.md)
for App Capture. IDE Capture, Windows-to-WSL integration, and Historical Import
are not enabled by CLI setup.

## Connect a Local CLI

In Koed Desktop, select **Antigravity CLI** during onboarding or open
**Settings > AI models > Antigravity CLI > Connect**. Koed detects a native
CLI installed on the same device. For a custom executable path, start Desktop
with `KOED_ANTIGRAVITY_EXECUTABLE` set to that absolute path.

From a Koed source checkout with the local runtime prepared:

```bash
pnpm koed setup antigravity --json
pnpm koed check antigravity --json
```

For an installed Koed control plane, use `koed` instead of `pnpm koed`. To use a
CLI not found on `PATH` or in the standard install directory, set
`KOED_ANTIGRAVITY_EXECUTABLE` to its absolute path when running setup.

Setup verifies the client version, registers Koed's MCP Server and Capture Hook
in the Antigravity user profile, and records Capture consent for the active
Koed home. It refuses to overwrite a `koed` entry that it cannot identify as
its own. It does not add permission grants to Antigravity. Approve MCP tool use
through the client's normal approval flow.

Google uses shared user-level customization files on some Antigravity surfaces.
Connecting the CLI does not consent to App or IDE Capture. The CLI watcher
only reads the CLI transcript directory and requires the native CLI's Folder
association before writing Capture records.

Koed begins retaining eligible new records only after connection. The watcher
finds the native Conversation and Folder through the read-only ACP session
list; ACP is not used to send prompts or run Conversations. The Capture Hook
only wakes the watcher. Capture follows the effective Capture Policy and starts
a new source generation when resuming beyond excluded bytes. See [the source
contract](raw-ingestion-projection.md#antigravity-cli-source-contract).

## Recall with a Local Memory Model

MCP registers the existing Koed Recall tools. Antigravity can request Recall
using any configured Koed Memory Answer model. To have Antigravity also
synthesize the answer, select **Antigravity CLI** in Desktop's **Memory Model**
settings and choose one of the reported models. Koed uses that model for Memory
Answers, LCM Summaries, session titles, and Curated Memory reviews. Selecting
the Memory Model does not enable managed Antigravity Conversations in Koed.
The catalog is specific to the signed-in account. To use less reasoning, pick
the lowest tier it actually reports; Koed does not invent a cheaper model ID.

For an environment-level Memory Answer default, start the Local AI Runtime
with these settings:

```bash
export MEMORY_ANSWER_PROVIDER=antigravity
export MEMORY_ANSWER_MODEL='replace-with-an-id-from-agy-models'
```

Pass those variables to the process that starts Koed, not just to the shell
that opens Antigravity. A saved Memory Answer assignment takes precedence.
Koed does not change the default provider or substitute another model. Choose
the native model ID, including its reasoning tier when Antigravity lists tiers
as distinct models. Memory Answers start with Koed's scoped first-pass
Evidence Bundle. When more evidence is needed, the worker can call the same
`scan`, `search`, and `expand` tools as other Memory Models. Koed applies
the original request's authorization and budgets to both stages and validates
citations against evidence delivered to the worker.

Those retrieval tools are available only inside the Memory Answer attempt,
through a private loopback MCP server. They are not added to the user's
Antigravity MCP configuration and do not grant access to other tools or
Conversations. LCM Summaries, session titles and Curated Memory reviews
do not receive follow-up retrieval tools.

Antigravity synthesis requires a clean signed-in CLI profile: user hooks, MCP
servers, rules, skills, agents or plugins can change what the harness runs, so
Koed rejects those profiles for synthesis. That limitation does not prevent
ordinary Capture or calling the MCP tools with another configured Memory
Model. Koed does not Capture its private synthesis worker Conversations;
Antigravity may still retain them in its own profile. Evidence admitted to the
worker is sent through the selected Antigravity model under the User's Google
account, just as other Memory Models send admitted context to their provider.

## Repair or Disconnect

In Desktop, open the actions menu on the Antigravity CLI row. **Check again**
checks readiness without authorizing Capture. **Repair integration** and
**Disconnect** require confirmation. Koed keeps the saved Memory Model choice
but marks it unavailable after disconnect; reconnect or choose another model.

```bash
pnpm koed repair antigravity --json
pnpm koed remove antigravity --json
```

Removal revokes Capture first, then removes only Koed's own profile entries.
It does not delete Antigravity Conversations or previously retained Koed
Memory. If an entry has since been edited, Koed preserves it rather than
assuming it still owns it.
