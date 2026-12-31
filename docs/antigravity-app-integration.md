# Antigravity App Integration

Connect the standalone Google Antigravity App to Koed for Capture and Recall on
the same native Linux/WSL or macOS system. Install the App separately and sign
in through Google in the App. Neither the Antigravity CLI nor a separate Google
sign-in to that CLI is required for App Capture or MCP configuration.

In Koed Desktop, select **Antigravity** during onboarding or go to
**Settings > AI models > Antigravity > Connect**. If Koed cannot find the
App executable, set `KOED_ANTIGRAVITY_APP_EXECUTABLE` to its absolute path
before starting Koed Desktop. On Linux, point it at the executable inside the
extracted App, not the downloaded archive. From a prepared source checkout:

```bash
pnpm koed setup antigravity --json
pnpm koed check antigravity --json
```

Use `koed` instead of `pnpm koed` with an installed Control Plane.
One connection covers both native Antigravity installations on this system
and profile. If you install the CLI later, keep Koed running or start it
again so it can detect and configure the CLI without another connection.
Connect adds Capture Hooks and registers Koed's MCP Server in Google's
shared local configuration. It does not grant tool permissions or change
your Google sign-in. Restart the App after connecting if it has not reloaded
the configuration. Approve tool use through the App's normal flow.
Rerun setup if an older draft connection is missing the startup or
request-scope hook.

Capture starts with new eligible work. Koed reads only the matching public
transcript and applies Capture Policy. If the App reports no mounted Folder,
Koed records no Folder. If the App reports multiple mounted Folders, Koed
uses the App's default working Folder as the recorded Folder, but Capture
must be permitted for every mounted Folder. Koed does not turn those
Folders into named Projects. Folder and Git Anchor grouping use the identity
observed at Conversation startup when available. Koed does not infer an
original identity from an old Conversation's current Folder.
Native no-Folder and multi-Folder validation
is pending; only the single-Folder path has been exercised in the App.
Capture uses completed-turn observations, not the rest of the transcript.
A fully idle Stop must match the request and mounted Folders observed before
model invocation. A later observation does not authorize missed turns or
turns whose mounted scope changed during execution.
A later eligible request with different mounts continues the same
Conversation in a new signed journal generation.
App and Koed running on different operating systems, and the standalone
Antigravity IDE, are not supported by this setup.

For eligible live and imported turns, Koed saves supported tool calls and
results in Personal Memory. Tool arguments and output can include commands
and file contents. The Conversation shows tools collapsed. [Short previews](raw-ingestion-projection.md#personal-tool-activity)
are searchable. The separate Team source export still contains only visible
messages.

New local connections allow Historical Import from your regular profile by
default. In Desktop setup, Historical Import waits for you to confirm the range.
The range you choose during setup or in **Settings → History** applies
to both installations. **New conversations only** skips earlier Conversations.
With a wider range, Koed can import eligible App Conversations from the
documented public transcript store across as many pages as needed.
The same permission applies to both installations. Koed does not reconstruct mounts from a current App
Project. When the original Folder is unknown, an imported Conversation has
no inferred Folder assignment. Historical Import waits while Personal Capture
is disabled or a restrictive Folder policy could apply to an unknown mount.
Use **Allow import** or **Stop import** in
the Antigravity actions menu under **Settings > AI models**. You can also run
`koed setup antigravity --import-history` or
`koed setup antigravity --without-history`.

Use Koed's existing MCP Recall tools and a configured Koed Memory Model.
The native pre-tool hook supplies the Conversation identity for Project
Recall without changing Antigravity's tool approval. Koed uses recorded
Project membership, including when the Conversation has several Folders.
If a new Conversation calls Recall on its first turn, Koed can register it
for Project lookup after checking the native request and every mounted
Folder against current consent and Capture Policy. It does not retain the
turn until a matching, fully idle Stop. A Conversation with no available
Project does not fall back to Global Recall.
If a call to `memory_answer` uses `delivery_mode="non_blocking"`, keep its
`task_id` and call `memory_answer_result` to collect it or
`memory_answer_cancel` to cancel it. The App does not receive a follow-up
message from Koed. See [asynchronous Memory Answers](async-memory-answer.md).

The App itself does not provide a Koed Memory Model or let Koed start a
managed Conversation. To select Antigravity for Memory synthesis, install the
[Antigravity CLI](antigravity-cli-integration.md#recall-with-a-local-memory-model)
on the same system. You do not need a second Capture connection.

Disconnect in Desktop or run `pnpm koed remove antigravity --json`. This
stops future Capture and Historical Import for both Antigravity installations,
removes Koed's owned registrations, and leaves retained Memory and native
Conversations in place.
