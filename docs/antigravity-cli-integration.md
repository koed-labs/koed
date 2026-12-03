# Antigravity CLI Integration

Install the official Antigravity CLI separately and sign in through Google in
the CLI. Koed does not bundle the executable or read Google's credentials.
Use Antigravity CLI 1.5.21 or newer, on the same native Linux/WSL or macOS system
as Koed. The same connection covers the standalone [Antigravity App](antigravity-app-integration.md)
on that system and profile. IDE Capture and Windows-to-WSL integration are not enabled
by CLI setup. Historical Import requires separate consent.

## Connect a Local CLI

In Koed Desktop, select **Antigravity** during onboarding or open
**Settings > AI models > Antigravity > Connect**. Koed detects a native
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
Rerun setup if an older draft connection is missing the request-scope hook.

One connection covers eligible Capture from the CLI and standalone App in the
same native profile. Koed checks for the other installation while it is
running and on restart. If it finds it, Koed configures it under the existing
connection. This does not include the Antigravity IDE. The CLI watcher
only reads the CLI transcript directory and requires the native CLI's recorded
working Folder to agree with the Capture Hook before writing Capture records.

Koed begins retaining eligible new records only after connection. The watcher
finds the native Conversation and Folder through the read-only ACP session
list; ACP is not used to send prompts or run Conversations. For the CLI's
Gemini API-key mode, make `GEMINI_API_KEY` and any configured
`GOOGLE_GEMINI_BASE_URL` available to Koed's local runtime so the CLI can start
for discovery. The CLI does not receive Koed's API Token. Koed matches a
fully idle Stop to the same request and Folder scope observed before model
invocation. It does not retain prompt text in these observations. Koed checks
Capture Policy for every mounted Folder, and does not recover unobserved
turns from the session list alone. When ACP reports additional Folders, they
must agree with the hook. Personal Device Sync can use the completed
turn once Koed has consumed that exact range from the signed journal.
Capture starts a new source generation when mounted Folders change or
Capture resumes beyond excluded bytes. A completed turn with a record that
exceeds Koed's per-record limit is skipped as a whole; later eligible turns can
still be captured. The Conversation keeps its original identity.
See [the source
contract](raw-ingestion-projection.md#antigravity-cli-source-contract).
For new Conversations, the startup hook records the Folder and any detected
Git Anchor for grouping, when that Folder matches the native session list.
Koed does not infer an original identity for an older Conversation from the
current filesystem.

## Historical Import

Open the Antigravity actions menu under **Settings > AI models** and choose
**Allow Historical Import**. Koed checks eligible earlier CLI and App Conversations
through the same Personal Historical Import pipeline as other AI Clients.
If a recorded Folder has since been removed, Koed can still import the
Conversation under that original path. It does not follow a symlink that
redirects the recorded Folder elsewhere.
Koed does not use a current listing as proof of every Folder mounted in an
older Conversation. It uses the recorded working Folder for grouping and
waits if a restrictive Folder policy could apply to another mount.
Home shows a single Antigravity import status, separately from live Capture. Use **Withdraw
Historical Import access** to stop importing; this does not disconnect live
Capture or remove already retained Memory.

From the CLI, use `koed setup antigravity --import-history` or
`koed setup antigravity --without-history`. Plain connect and repair do not
authorize earlier Conversations.

## Recall with a Local Memory Model

MCP registers the existing Koed Recall tools. Antigravity can request Recall
using any configured Koed Memory Answer model. For non-blocking Recall, use
`memory_answer` with `delivery_mode="non_blocking"`, then keep the returned
`task_id`. Call `memory_answer_result` with that ID when the answer is needed,
or `memory_answer_cancel` if it is no longer needed. Koed does not push a
follow-up message to the CLI. See [asynchronous Memory Answers](async-memory-answer.md).

For Project Recall, the native pre-tool hook supplies the current Conversation
identity. Koed checks membership using the captured Conversation and does not
select a Project from the MCP process's working directory. This hook does not
approve tool use or change the native permission flow.
On the first turn of a new Conversation, Koed can register the Conversation
for Project lookup after the native pre-tool observation matches the start
of the request, the independent ACP working Folder, and current consent and
Capture Policy. No messages are retained until a matching, fully idle Stop.
If there is no available Project, Koed does not select Global Recall instead.

To use Antigravity for Answer Synthesis, select **Antigravity** in Desktop's **Memory Model**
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

When Antigravity rejects a Memory Model request, Koed reports a short reason
when the CLI supplies a recognized error status. For example, it can report a
rate limit or exhausted quota. Koed does not copy the CLI's raw diagnostic
text or wait beyond the workflow's timeout for native retries.

Those retrieval tools are available only inside the Memory Answer attempt,
through a private loopback MCP server. They are not added to the user's
Antigravity MCP configuration and do not grant access to other tools or
Conversations. LCM Summaries, session titles and Curated Memory reviews
do not receive follow-up retrieval tools.

Antigravity synthesis requires a clean signed-in CLI profile. If your normal
profile has user hooks, MCP servers, rules, skills, agents or plugins, you can
keep them and configure a separate Koed Memory Model profile instead:

During onboarding, use **Set up private Antigravity profile**. In Settings,
choose **Set up private Memory Model profile** in the Antigravity actions
menu. After confirmation, copy the sign-in command and run it in your
terminal. Once signed in, check Antigravity again before selecting a model. From
the CLI, the equivalent setup is:

```bash
pnpm koed setup antigravity --memory-model-profile
```

Run the sign-in command printed by Koed. It calls
[Antigravity's native sign-in](https://antigravity.google/docs/ide/extensions/acp/)
in the private profile; you can use the same Google account. Koed does not copy
credentials, hooks, or settings from your normal profile. Capture and Recall
from your normal profile stay connected. The private Memory Model is
unavailable until Antigravity can report its signed-in model catalog. Koed
does not switch to the ordinary profile or choose a replacement model if
the private profile is unavailable.

Choose **Deselect private profile** or use
`pnpm koed setup antigravity --without-memory-model-profile` to stop using
the private profile. Disconnecting Antigravity also deselects it.
Neither action deletes its native sign-in or work history. The normal
profile still has to be clean if you choose it for synthesis. Koed does not
Capture its private synthesis worker Conversations; Antigravity may retain
them in its own profile. Evidence admitted to the worker is sent through
the selected Antigravity model under the signed-in account, just as other
Memory Models send admitted context to their provider.

## Repair or Disconnect

In Desktop, open the actions menu on the Antigravity row. **Check again**
checks readiness without authorizing Capture. **Repair integration** and
**Disconnect** require confirmation. Koed keeps the saved Memory Model choice
but marks it unavailable after disconnect; reconnect or choose another model.

```bash
pnpm koed repair antigravity --json
pnpm koed remove antigravity --json
```

Removal revokes Capture and Historical Import for both installations first,
then removes only Koed's own profile entries.
It does not delete Antigravity Conversations or previously retained Koed
Memory. If an entry has since been edited, Koed preserves it rather than
assuming it still owns it.
