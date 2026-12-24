# Floating Kin

The Chief of Staff Kin shows recent captured Personal Conversations. Capture
can lag or miss activity, and imported history does not count as recent
activity. Subagent Captured Sessions are excluded from the recent Conversation
chips, matching the Project sidebar's top-level Conversation list.

For paginated Codex transcripts, Koed counts an `item_completed` record as a
recent message only when its canonical kind is `message` and its actor is the
User or assistant. Tool and reasoning records alone cannot create a chip.

Each chip and tracked sidebar row shows a pulsing green dot while its
Conversation's turn looks underway, in place of the capture age. For Pi, only
an unexpired report from the connected Pi extension shows the dot. For Codex
and Claude Code it is a best guess from the latest captured item in the main
transcript (Claude Code child agents never reopen a finished turn):

- A turn-end marker (Codex `task_complete` or `turn_aborted`, the Claude Code
  Stop hook) or an assistant reply that has been quiet for 30 seconds means
  the turn finished.
- A request, tool call or result, reasoning, or a fresh reply means it is
  underway, but only while something was captured in the last 10 minutes. For
  Codex, any captured event counts except bookkeeping records and developer or
  system messages.

Once the dot goes, the capture age takes its place. When capture can't tell,
the chip shows the age too, which doesn't mean the Conversation is idle or
finished.

Antigravity App and CLI show captured activity separately. They do not show a
working dot based on messages that are only captured after the native turn.
Previews and summaries use authorized, projected messages; the native turn
completion marker is not summary content.

Grok Build CLI and Desktop editor chips identify the source of each
Conversation. Only completed live turns appear. Previews use projected
messages and summaries use sealed Personal Memory. Historical Import does
not create live activity.

Inside Koed, the Chief of Staff takes the logo's place on the Home button at
the top of the left rail. The live Conversation chips sit directly below it,
including when the Projects and Anchors sidebar is collapsed. The floating
overlay keeps its chips above the Kin. A Conversation in exactly one named
Project uses that Project's Kin; one in zero or several uses the neutral Kin.
Anchors don't supply a Kin. A Conversation the Kin is tracking also shows the live
dot or its capture age at the end of its sidebar row. Hovering the row shows its
Actions button there instead, as with a row's time. **Show captured context** in
Actions opens the same dialog as a chip, beside the row.

On macOS, turn on **Chief of Staff** under **Settings → General** to show the
floating Kin when you minimise, hide or close the Koed window. Switching to
another app while the window stays open keeps the Kin in the rail.
The floating Kin and its chips return to the desktop position you last
dragged it to in this Desktop session. The rail keeps its chips and sidebar
row markers while the Kin floats. When you show the window again, the Kin
returns to the rail once the overlay finishes sliding out. With reduced motion enabled, the switch
is immediate. Each time the floating Kin appears, and whenever the pointer
leaves it, it stays live for three seconds, then glances up and fades to the
Koed logo. Hover it, or one of its Conversation chips, to wake it. The overlay does not take focus automatically; use
**Window → Focus Floating Kin** for keyboard access. Click the floating avatar
itself to open or focus Koed Desktop, or drag it to move the overlay. Clicks
around the Kin and its controls pass through. The overlay stays at 100% page
zoom; the main Desktop window can zoom independently. Quitting Desktop closes the overlay
even if the Local AI Runtime stays up.

The floating Kin shows active Personal MCP recalls even when Koed Desktop is
running in the background without a window. Click the animated Kin to open
that task in Recall activity. When Desktop has supplied a matching Project
look, the widget uses it. Otherwise it shows the default Project Kin.

Click a Conversation chip to see its captured context on the same surface,
without reopening the Koed window from the desktop overlay. The dialog shows
when the Conversation was last captured and, when available, its title, Project,
and short excerpts of the latest captured request and reply. The summary card
appears above **Last Captured Request** and **Last Captured Reply**. Each
excerpt has its own loading placeholder and ends with an ellipsis. A reply
that predates the latest request is marked **Before this request**. The
preview uses no model and does not indicate whether the AI Client is still working.
Click the Conversation title to open that Conversation in Koed Desktop. From
the desktop overlay this brings the Koed window forward first.
Choose **Summarize conversation** for a brief on the latest captured work.
**Open last summary** reopens
the chip’s most recent successful summary, even after moving between the
sidebar and desktop, without using the model again. The settings button in the
dialog opens **Settings → AI models**. There is no free-text prompt. An answer
separates the account of captured work from any inference. **As of** is the time
of the newest cited source, calculated by Koed. It is not the current state of
the AI Client. The answer identifies its sources and the synthesis AI Client,
model, and reasoning effort when available.

## Read and synthesis path

1. The active Desktop or overlay renderer asks the main process for activity,
   a bounded preview, or a fixed summary through its own preload. Desktop can
   read activity at either placement to keep its rail chips; previews and
   summaries come only from the surface that currently holds the Kin. Neither
   renderer receives API credentials or raw records. The main process reads an authenticated loopback registration
   for the existing Local AI Runtime. While Desktop is starting and the runtime
   hasn’t published its endpoint yet, the Kin shows that it’s starting. The Kin
   never starts or resumes a runtime, including after **Stop Koed**. If Koed is stopped, start it explicitly from
   Desktop to use the Kin again.
2. The runtime asks the local API for recent Personal activity. Activity and
   evidence reads require a Personal API Token and the Local AI Runtime’s
   same-user registration proof over loopback. Hosted deployments cannot serve
   those reads. Preview reads use the same authorization. Desktop polls a bounded feed of captured messages from the last
   30 minutes, ordered by captured activity time. Replay and imports do not
   create a fresh activity signal. The activity feed contains only Conversation,
   Project, AI Client, time and turn-state metadata; the turn state is derived
   from captured item types and turn markers, never from message text. The runtime can add a short-lived Pi
   status to already eligible chips. It matches the authenticated owner's Pi
   Conversation and rechecks its Personal Capture Policy and connection. This
   does not create, reorder, or keep a chip in the feed. Opening a chip makes a separate
   local-only preview request for that Conversation. It checks that the
   Conversation still qualifies for the feed and returns only short excerpts of
   eligible Personal messages. Unfinished turns must pass the same proof as
   summary evidence; Pi previews are sealed only. Local reads do not require
   [optional Desktop sign-in](desktop-accounts.md); synthesis still
   requires the assigned AI Client to be ready. There is no Team path.
3. For a Conversation summary, the API can supply eligible captured items from
   the latest unfinished Claude Code or Codex turn before its Memory Events
   seal. Pi uses sealed Personal Memory only: its raw turn boundary is not yet
   verified here. A matching Claude Code completion signal closes the raw turn.
   If a safe turn boundary or complete initiating Claude Code message cannot be
   established, the read uses applicable sealed Personal Memory or returns no
   evidence. Kin uses the main Claude Code transcript rather than mixing its
   turn sequence with child-agent transcripts. Older capture without enough
   information to establish completeness and initiating messages above the raw
   evidence limit use the sealed path. A Project summary uses sealed Personal
   Memory for the selected Project and only if it still matches the
   Conversation's resolved Project. A Project change hides any previous Project
   result and cancels pending work.
   Sealed discovery scans at most 128 candidates for 32 eligible messages;
   tool-only rows do not consume message slots. Evidence is bounded and
   filtered for owner access, deletion, exclusion, and capture eligibility.
   Approval Activity, hidden reasoning, and generic raw
   records are not passed to the synthesis AI Client. The API does not do LLM
   synthesis.
4. Before sending a prompt, the runtime rechecks every proposed evidence item
   by exact ID and content, including items the answer might never cite. For
   Project pages it also verifies the Project name and local Anchor context
   again. If verification fails, the runtime withholds the prompt.

   The runtime passes the evidence as data to a short, separate synthesis task
   using the explicit Memory Answer assignment. The selected AI Client can
   differ from the AI Client shown in the captured activity. Codex, Pi,
   Antigravity CLI and Grok Build CLI can generate summaries. Koed does
   not switch clients if the assignment fails. The assignment needs a current capability
   snapshot for the configured executable and profile. Review it under
   **Settings → AI models**.

   Codex uses the assigned profile's existing native sign-in, without copying
   credentials or requiring a second profile. It runs in an empty working
   directory in a fresh, ephemeral App Server thread with the same read-only,
   no-approval sandbox as Memory Answer and no Koed retrieval tools. The runner
   requests that Codex disable configured MCP servers, user hooks, prompt
   logging, and OpenTelemetry exporters for the summary. Kin checks the
   effective prompt logging and exporter settings before sending evidence. If
   they are enabled or cannot be verified, the summary is unavailable. These
   checks do not change Memory Answer or the assigned profile. Read-only is not
   a guarantee that no commands can run. Kin checks sign-in in the assigned
   profile, but the existing Memory Answer assignment screen may still report
   a Keychain-only profile as signed out when saving a new assignment. An
   existing working assignment needs no additional setup.

   [Grok Build CLI](grok-build-integration.md#choose-a-memory-model) runs
   in a temporary profile with native tools disabled. The summary task has
   no retrieval tools. Koed checks each cited ID against the supplied
   evidence before saving a summary.

   Antigravity CLI uses the same isolated Memory Model runner as Memory Answer,
   with no retrieval or action tools for this task. A customized native CLI can
   use its separately signed-in Memory Model profile. Antigravity App can
   supply captured messages but does not run synthesis.

   Claude Code Conversations still appear in Floating Kin, but Claude Code is
   unavailable for Kin synthesis. The supported Claude Agent SDK cannot prove
   before launch that organization-managed hooks will not run. The runtime
   refuses the task rather than sending captured evidence to an unverified
   process. This does not change Claude Code capture or Memory Answer execution.
   The Local AI Runtime logs a reason code without logging the provider's raw
   output. Synthesis uses the assigned AI Client subscription and may incur usage.

5. The runtime validates citations and again checks every admitted evidence item by
   ID, including uncited items. Newer capture does not displace items from this
   check. An item that seals during synthesis must still match its eligible
   sealed source; ambiguous lineage, changed content, or revoked access causes
   the result to be discarded. The runtime computes the freshness timestamp and
   returns a transient result. It requests cancellation after 30 seconds; the
   AI Client may need additional time to shut down. Cancelling or closing the
   dialog discards in-flight work. The Local AI Runtime keeps the latest
   successful summary per recent Conversation in a bounded in-memory cache.
   Opening it again rechecks every admitted evidence item, including uncited
   items, before showing the answer. Project summaries also require the same
   Project. History expires and is lost when the Local AI Runtime restarts.
   This path creates neither a Conversation nor a durable Memory Answer.
   It does not start, continue, interrupt, or hand off any captured work.

Conversation summaries shown on the Project and Conversation pages reuse
the same evidence selection, owner checks, isolated synthesis, and Memory
Model assignment. The separate, bounded Local AI Runtime page caches expire
after 24 hours or on runtime restart. Before returning a cached summary on
read or refresh, the runtime verifies that every admitted item is still
eligible, including uncited items and items that match the latest sample.
Reading a card also checks for newer eligible items or a changed Memory Model
assignment without a synthesis call. Desktop polls visible cards in bounded
batches, rechecking rows that return to view and backing off when throttled.
Each batch shares the owner and Memory Model checks, not evidence validation.
If an evidence read is throttled, verified siblings can still update. Desktop
retry batches get smaller and omit unverified summaries.
Desktop only generates summaries on demand. If the Memory Model finds no
supported overview or priorities for a named Project, Desktop remembers that
successful result rather than retrying with the same evidence. A manual
refresh can also apply a changed AI Client, model, or reasoning effort to the
same evidence. Refresh uses the newest eligible
evidence and a two-bullet task prompt. The runtime returns the current
verified summary when both the evidence and model assignment are unchanged
and admits only one refresh at a time per Conversation or Project.

The Project page also has a Project-wide summary. The authenticated Personal
Memory API selects eligible sealed Memory from Conversations included in that
named Project directly or through an Anchor. The runtime combines bounded
newest and oldest samples, up to 32 unique Memory items within 48 KB. It adds
the Project name and up to eight local Anchor sources within 14 KB. It reads
top-level README excerpts from verified Git Anchor checkouts and first-level
file and folder names from available Folder Anchors. Before reading a README,
the runtime checks current Git remote selection and all effective fetch and
push URLs. It respects explicit checkout pins and does not write Project
metadata. These sources supply the Project overview, which can be generated from a verified README before
Memory is sealed. Recent priorities use the recent sealed Memory. The runtime
checks Project context and all admitted Memory before showing a cached summary.
The evidence count includes unique admitted Memory items and eligible Anchor
sources. It compares the current inputs with the verified cached summary and
counts all eligible inputs when there is no verified summary.

See [Desktop settings](desktop-settings.md#general),
[Raw ingestion and Projection](raw-ingestion-projection.md), and
[AI Client synthesis only](adr/0001-ai-client-synthesis-only.md).
