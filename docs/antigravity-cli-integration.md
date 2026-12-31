# Antigravity CLI Integration

Install the official Antigravity CLI separately and sign in through Google in
the CLI. Koed does not bundle the executable or read Google's credentials.
Use Antigravity CLI 1.5.21 or newer, on the same native Linux/WSL or macOS system
as Koed. The same connection covers the standalone [Antigravity App](antigravity-app-integration.md)
on that system and profile. IDE Capture and Windows-to-WSL integration are not enabled
by CLI setup. New local connections include Historical Import by default.

## Connect a Local CLI

In Koed Desktop, select **Antigravity** during onboarding or open
**Settings > AI models > Antigravity > Connect**. Koed detects a native
CLI installed on the same device. The onboarding card shows one version,
using the CLI version when available and the App version otherwise. For a
custom executable path, start Desktop with `KOED_ANTIGRAVITY_EXECUTABLE`
set to that absolute path.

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
Koed home. Setup and repair can replace Koed-generated entries for that
home and recreate a missing registration receipt. Koed preserves custom
entries. To switch Koed installations, confirm **Repair** in
**Settings > AI models** or run `koed repair antigravity`. Repair can replace
the other installation's Antigravity hooks and MCP Server entry in this
profile. Approve MCP tool use through the client's normal approval flow.
Rerun setup if an older draft connection is missing the request-scope hook.

Setup and repair check the hooks for each detected installation and the shared
MCP Server entry before writing any changes. If either installation has a
conflict, Koed leaves both connections unchanged. If a write or the final
verification fails, Koed restores the files it changed unless another process
edited them. Koed changes Capture or Historical Import permissions only after
verification succeeds. In Desktop, **Disconnect** remains available even if a
hook needs repair.

If you uninstall the App or the CLI, you can still manage the other installation.
Desktop and the CLI use the active native profile to report connection status.
If a registration belongs to another profile, Koed blocks new permissions.
If you use the CLI, Koed reads its installed version before it enables Historical
Import. The CLI must be version 1.5.21 or later.

Earlier builds stored separate permissions for the App and the CLI.
`koed check antigravity --json` reports each permission as on if either
installation has it.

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

For eligible live and imported turns, Koed saves supported tool calls and
results in Personal Memory. Tool arguments and output can include commands
and file contents. The Conversation shows tools collapsed. [Short previews](raw-ingestion-projection.md#personal-tool-activity)
are searchable. The separate Team source export still contains only visible
messages.

## Historical Import

New local connections allow Historical Import from your regular Antigravity
profile by default. In Desktop setup, live Capture can start when you connect.
Historical Import waits for you to confirm the range. The range you choose
during setup or in **Settings → History** applies to both CLI and App. **New
conversations only** skips earlier records. A wider range still requires permission
to import Antigravity history.

Koed imports eligible earlier Conversations as Personal Memory, newest first.
It processes up to 50 Conversations per page and continues through the chosen
range. On upgrade, Koed checks for Conversations missed by the old limit and
keeps completed work. If it cannot read the first complete record, it reports
the error and continues checking other Conversations.
If a recorded Folder has since been removed, Koed can still import the
Conversation under that original path. It does not follow a symlink that
redirects the recorded Folder elsewhere.
Koed does not use a current listing as proof of every Folder mounted in an
older Conversation. The recorded working path is used for Capture Policy.
Folder grouping requires a source-time Folder observation for that Conversation
or an explicit Folder correction. Import waits if a restrictive Folder policy
could apply to another mount.
An imported Conversation with a recorded working Folder can match a Project's
Git Anchor. Koed checks the start of the imported Conversation and verifies that
the checkout on the importing device predates it and matches the Project's Git
remote. A Conversation without a recorded working Folder cannot match this way.
Home shows a single Antigravity import status. To change the setting, open the
Antigravity actions menu under **Settings > AI models**. Choose **Allow import**
to turn on Historical Import. Choose **Stop import** to turn it off.

From the CLI, use `koed setup antigravity --import-history` to allow import or
`koed setup antigravity --without-history` to withdraw access. You can run the
withdrawal command before connecting to start with live Capture only. Repair
keeps the current choice for a connected profile.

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

Antigravity uses a separate, clean CLI profile for Memory Model tasks. Sign in
to this private profile to use Antigravity for Memory Answers or other Synthesis.
Koed reads live and earlier Conversations from your regular profile.

During onboarding, choose Antigravity as the AI Client. Choose a model and
a reasoning level from the choices that Antigravity reports. Select
**Save and continue**. If you still need to sign in, the dialog guides you
through private profile setup. Copy the sign-in command and run it in your terminal.
Paste the sign-in code from the browser into the terminal. Return to the
dialog and select **Check Antigravity**. Koed saves your choice and continues
when it finds the model in the private profile. In **Settings → AI models → Memory Model**,
choose Antigravity, a model, and a reasoning level. Select **Save**.
If you need to sign in, Koed opens the same dialog and saves your choice after
it checks the model.

On Home, **Connect** turns on Capture straight away. If the Antigravity CLI
needs a private profile or sign-in, Koed opens the same setup dialog. You can
cancel and keep capturing Conversations. Signing in from Home leaves your
current Memory Model unchanged.

You can also set up the private profile from the CLI.

```bash
pnpm koed setup antigravity --memory-model-profile
```

This command connects Capture first. If private profile setup fails, the
command exits with an error and reports whether Capture and Historical Import
are on. With `--json`, check `captureConnected` and `historyAuthorized`.

Run the sign-in command printed by Koed. It calls
[Antigravity's native sign-in](https://antigravity.google/docs/ide/extensions/acp/)
in the private profile. You can use the same Google account. Antigravity stores
the private sign-in in that profile's restricted directory. The private profile
uses file storage for sign-in and model requests, including on macOS. Credentials,
hooks, and settings from your normal profile stay there. Capture and Recall
from your normal profile stay connected. The private Memory Model is
unavailable until Antigravity can report its signed-in model catalog. If the
private profile is signed out, the Memory Model picker can show models from
the ordinary profile. The picker can also show these models before you set up
the private profile. Koed confirms your choice against the private profile's
own catalog before saving it.

In **Memory Model**, choose **Deselect profile** or use
`pnpm koed setup antigravity --without-memory-model-profile` to stop using
the private profile. This command leaves Capture and Historical Import
unchanged. Run it separately from `--import-history`. Disconnecting
Antigravity also deselects the private profile.
Antigravity keeps the private sign-in and work history on disk. Synthesis
Conversations belong to that private profile. Antigravity can retain them
there. Evidence admitted to the worker is sent through
the selected Antigravity model under the signed-in account, just as other
Memory Models send admitted context to their provider.

## Repair or Disconnect

In Desktop, find the Antigravity row in **Settings → AI models**. **Check again**
refreshes the Capture connection status. If the row offers **Repair**, choose it
and confirm. To disconnect, choose **Disconnect** from the actions menu and
confirm. Koed marks the saved Memory Model unavailable after disconnect.
Reconnect Antigravity or choose another model.

```bash
pnpm koed repair antigravity --json
pnpm koed remove antigravity --json
```

Removal revokes Capture and Historical Import for both installations first,
then removes only Koed's own profile entries.
It does not delete Antigravity Conversations or previously retained Koed
Memory. If an entry has since been edited, Koed preserves it rather than
assuming it still owns it.
