# Desktop settings

Open Settings with the gear button at the bottom of the Desktop sidebar. Choose
General, AI models, History, Summaries, Services, or About in the Settings sidebar.
In a narrow window, these sections appear across the top.

## General

General lists Appearance, On this device, and Optional tools, in that order.
Appearance selects System, Light, or Dark. Device preferences include opening
Koed at login, menu-bar visibility, and a nested Graphics page.
Run setup again remains available when the installation supports it.
On macOS, the **Chief of Staff** switch controls whether the Kin can float
outside the Koed window. It is off by default. The Kin and its
[recent captured activity](floating-kin.md) are still available in Koed when
floating is off.

Open **Graphics** to choose **Classic**, **Balanced**, or **Max** Kin resolution.
The preview updates as you move the slider. Desktop saves your choice when you
release the slider or select a stop with the keyboard. Classic and Balanced cap
large Kin renders at 96 and 160 pixels respectively. Max keeps the current
display-scaled detail. Small avatars already render at lower resolutions.
Changes to **Graphics acceleration** take effect after restarting Koed.

Optional tools always includes Command line. Privacy Filter appears when Desktop
starts with `KOED_TEAM_COLLABORATION_ENABLED=true`. Select a card to open its
setup page in the right-hand settings pane. The parent-labelled back
button returns to General. Escape also goes back one level; Escape on the
General overview closes settings.

Setup continues while you return to General, switch settings sections, or close
settings. Reopen the tool page to see current progress. To cancel Privacy Filter
installation, use its explicit cancellation action while it is available.
Cancellation is no longer available during activation.

Privacy Filter installation downloads the optional runtime and pinned model.
Read [Optional Privacy Filter installation](optional-privacy-installation.md)
for readiness, supported platforms, verification, cancellation, and recovery.
Downloaded files alone do not establish readiness. A staged or failed
installation reports its current state and the next supported action.

Command line installs the desktop launcher and configures the shell PATH.
After setup reports ready, open a new terminal and run `koed status`. If PATH
configuration fails after the launcher was installed, retry setup to complete
PATH configuration. Removing the command line removes its Koed-managed PATH
entry and launcher; unrelated commands and shell configuration are preserved.
An unavailable installer bridge or an operation that requires a packaged app
shows that restriction rather than claiming installation succeeded.

## AI models

[Grok Build](grok-build-integration.md) has one row for the CLI on Linux and
WSL. On Apple silicon Macs the same row also covers the Desktop editor.
Connect adds all detected installations. The row shows their versions
together. Disconnect removes access for all connected installations.
The signed-in CLI provides the Memory Model list. Connecting Desktop alone supports Capture and Recall.

New connections use the history range you confirm. Desktop shares settings
with Cursor and imports compatible Cursor Conversations. **Import status**
combines the counts for connected installations. Choose **Stop import** to
stop importing earlier Conversations and keep live Capture on.
Use **Import history** to resume. Repair keeps your choice.
If you chose **New conversations only** when you connected, changing the
range in History starts imports unless you explicitly stopped them.

Select an AI Client square on Home to open **Settings → AI models** with
that client’s row focused. A row shows **Connected** when its Capture and MCP
setup is intact. Memory Model limitations are noted separately. For example,
Claude Code can have MCP installed while Recall through its CLI is unavailable
until you sign in. Copy `claude auth login`, run it in your terminal, then
select **Check again**. Check shows readiness failures even if model discovery
succeeds. Missing capture consent or a confirmed Codex Capture Hook configuration
fault can be resolved with **Repair integration**, which asks for consent before
making changes.

During onboarding, you choose a Memory Model after you confirm the history range.
If local services restart, Koed waits up to ten seconds for the Local AI Runtime
to accept the model check. If the check fails, select **Try again** to refresh
the list.
This client, model, and reasoning level apply to Memory Answer synthesis, LCM
summaries, captured-session titles, and Curated Memory reviews. To change your
choice later, open **Settings → AI models → Memory Model** or
**Settings → Summaries → Memory Model**. Choose the AI Client, model and
reasoning level, then select **Save**. A notification confirms the change.
Back returns to the section you opened the page from.

The selector lists clients that report available models and support Local
Synthesis. If Antigravity needs a private profile, Koed prompts you to sign in
when you save an Antigravity model.

For Grok Build, the CLI reports the reasoning levels available to the signed-in
account for each model. A fixed level appears as a read-only value. **Default**
lets the CLI choose. Reopen **Memory Model** after a plan or account change.

When earlier assignments differ, Settings asks you to choose a shared model.
Opening Settings preserves the existing assignments, even when a saved choice
can no longer run. A confirmed failure is shown on the Memory Model page
and on the matching Home square; unconfirmed availability does not trigger a
warning. A confirmed missing local registration for the saved default AI Client
also offers **Repair integration** without changing the **Connected** badge.
Koed does not switch models automatically. Each task keeps its own
execution timeout and retry limit when you save.

## History

Select the progress ring in the sidebar, then **Show more** to open
**History**. Select an AI Client to see how many Conversations are searchable
and how many remain. **Awaiting summaries** counts searchable Conversations
that still need at least one summary. Partially imported and skipped
Conversations appear separately and do not count toward either progress
figure. Open **View details** or **View reasons** for the import window and
any recorded reasons. When services are stopped, Koed shows saved progress.

If you upgrade from the 30-day version, Koed keeps **30 days** for all clients,
including any you connect later. If you already saved a range, Koed keeps it.
You can change the range here.

During setup, select your AI Clients and choose **Connect**. Check the
connection results, then choose **Continue** to set the history range.
Koed can save new Conversations from newly connected clients right away.
It waits for you to confirm the range before importing earlier Conversations,
even if you close and reopen setup. Clients you already connected keep their
existing permissions.

If the environment sets the range, Koed shows it for confirmation. If an
external runtime manages history, check its settings before you continue.

- **All available history** imports eligible Conversations as far back as possible.
- **Recent conversations** counts back from each client's first scan. A Conversation
  with activity in that range can include older messages. Choose 7, 30, or 90
  days, or enter an exact number.
- **New conversations only** skips the history import and keeps live Capture on.

The choice applies to all connected clients, including Antigravity CLI and App.
It respects each client's permissions and your Capture Policy. When the range
changes, Koed saves it and restarts local services before starting the import.
You can change it later with the History slider or the day field. Select **New**
to stop automatic imports. Shortening the range keeps earlier imports.
See [configuration](configuration.md) for environment overrides and restart behavior.

## Summaries

Project and Conversation summaries are generated on demand. Koed still checks
visible cards for newer eligible evidence or a changed Memory Model. These
checks do not run the Memory Model. Use **Generate** or **Refresh** on the card
when new evidence or a changed Memory Model is available.

Both summary types use the Memory Model shown under **Summary generation**.
Expand **Ingredients** or **Prompt** for either type to see the evidence, task
prompt, and synthesis instructions. Both start collapsed. Select the
**Memory Model** row to open the shared selector. The cog on a summary card
opens **Summaries** directly.

## Services

Services shows the number of healthy services and, when the deployment offers
embedding telemetry, pending embeddings and throughput. Counts reflect the
components reported by the installation; optional components need not be present.
Unavailable telemetry is not a zero count or an all-healthy result.

Select Service health to read each reported component's state and any attention
message. Select Embedding status to inspect model readiness, pending work,
estimated drain time, throughput, Memory and LCM queues, Live Projection, and
historical-import admission. These are nested pages, with no additional
expansion step. Use the back button or Escape to return to the Services overview
for service actions. Both detail pages offer Refresh status.

Select **Performance** to choose Low, Balanced (the default), or Full. Profile
cards show the embedding thread allowance for this device. Expand **Individual
settings** to adjust background priority, embedding threads, and transcript
check frequency with keyboard-accessible sliders. Transcript checks currently
apply to Codex only. Selecting any profile, including the current one, restores
its presets and removes saved individual overrides. **Discard** restores the
last saved values.

**Apply & restart** checks ownership and the configuration revision, stops local
services, saves the preferences atomically, and restarts services that were
running. If services are stopped, **Save preference** leaves them stopped.
Changes continue if Settings closes. A newer explicit stop request prevents an
automatic restart. Failed saves or restarts show an error; a saved preference is
not rolled back when a restart fails. After an interrupted operation, reopen
Performance and check Service health before retrying.

Environment settings take precedence and their controls are read-only.
External runtimes and runtimes owned by another installation cannot be changed
here. An external Embedding Service also makes the embedding-thread control
read-only. Concurrent configuration edits require discarding the stale draft.
Performance values describe the resolved startup configuration, not measured
CPU usage or a guarantee of the operating system's scheduling priority.

Embedding is up to date only when idle activity is backed by backlog telemetry.
The local status API reports `completedSources` for current Memory Events
and LCM summaries with complete work. A changed revision returns to the
backlog. `blockedOnDeviceClaim` counts pending sources that need a matching
Personal Device Sync claim. It is a subset of the pending event and node
counts. These totals contain no source text or identifiers. They neither
grant a lease nor describe the availability of a hosted service.

Missing telemetry reports unknown or unavailable progress. An unavailable
Embedding Service or incompatible model needs attention. Historical import can
pause while live capture has priority; its displayed reason describes admission,
not deletion or completion of pending history.

Refresh status requests a current snapshot. While Services is open, extra startup
refreshes run for up to one minute. Use Refresh status to check a longer startup
and begin another refresh window. Start or Restart Koed, Run diagnostics, Open
logs, and Copy diagnostics use the existing desktop operations. Failures remain visible;
a failed stop prevents restart from proceeding to start. Copied diagnostics
include only the existing allowlisted service states and timestamp.

### Hardware Acceleration

Hardware Acceleration appears below Service details. Its processing selector
shows the saved preference; the model row reports the backend verified by the
Embedding Service. The Privacy Filter row appears when Team collaboration is
enabled or Privacy Filter is installed. It reports the verified provider or
the current status.
CPU, CUDA, and Metal are processing backends; they are separate from the AI
Client's Memory Model. A saved automatic preference does not establish that a
GPU is active. Stopped services and unavailable observations are shown explicitly.
During a processing change, the summary shows progress until the new backend and
any installed Privacy provider can be checked.
Readiness comes from authenticated service health, including while the supervisor
is still starting. Local checks use the ports allocated to the running services.
After a successful change, the summary shows the current backend without a
completion notice or default footer message.

Choose CPU or the available GPU option and select **Apply**. GPU processing saves
the shared automatic preference, allowing visible CPU fallback. Changes retain
the embedding model and stored vectors and do not start reindexing. Switching
to CPU retains optional CUDA assets for reuse. **General → Graphics** controls
Desktop rendering.

On a supported Linux NVIDIA device without the add-on, select **GPU · CUDA**
to review download and free-disk requirements from the release catalog and
reusable local payloads. Select **Apply** to install and enable CUDA. Opening
Settings or changing the selector alone never downloads CUDA. A compatible
older installed runtime remains usable when an update is available.

When GPU processing falls back to CPU, the explanation appears in the existing
footer without adding a row or changing the card height. Startup and
operation failures remain visible; **Check again** refreshes an unavailable or
failed observation.

CUDA installation requires the pinned embedding model and validates GPU offload
and CPU/GPU embedding agreement before activation. Device discovery alone is not
inference verification. Only a successful installation saves automatic processing.
The existing card footer shows progress through download, verification, model
inference, and activation without adding a progress row. **Cancel** replaces
**Apply** while cancellation is available; it waits for installer cleanup. After a failure,
retry the explicit installation or apply CPU processing. Installed payloads remain
available for reuse.

Desktop confirms ownership and shutdown before saving a change for a running
installation, then restarts and checks the active backend. A failed stop prevents
the change. A stopped installation saves the choice and remains stopped. A newer
explicit stop prevents an operation from restarting services. Configuration that
changes after inspection requires another check before it can be applied.

Operator environment overrides, external Embedding Services, and runtimes owned
by another installation are read-only here. Operations are coordinated with setup
and native asset installation. Status belongs to the main process, so closing
the Settings section does not cancel a processing change.
Source installations identify their owner through the live supervisor lock, so
Settings in the same checkout can switch processing. Missing ownership is shown
as unverified rather than attributed to another installation. Older source
supervisors need one service restart to publish their ownership record.
Window reload reconnects to the same operation. A main-process interruption leaves
a local operation receipt; reopening rereads the actual runtime selection,
preference, model, and authenticated service state. It reports interruption without
inventing progress, claiming rollback, or restarting installation automatically.
Finished operation receipts do not reappear as notices after an application
restart. Current-session failures remain visible, with concise recovery copy in
the card and the detailed failure retained in the operation status.

The same preference affects an installed Privacy Filter. Its provider and
fallback are reported independently using its authenticated runtime status.
Embedding CUDA does not install or qualify Privacy CUDA, and embedding Metal
does not imply a Privacy provider. Unknown provider status is not GPU readiness.

## About

About shows the installed Koed Desktop version. Use **Check for updates** to check for a newer release when updates are available for this build. If Koed finds one, use **Download** to open its download.
