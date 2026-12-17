# Koed Desktop

## Current desktop interface

The Personal interface starts with staged local setup and AI Client
configuration. Setup progress comes from the real setup workflow. Failure
preserves selections and offers a retry. Running setup again preserves Personal Memory, Projects,
Conversations, and saved customization.

Local setup verification records the core `doctor` result. Codex setup and
repair report their own results without replacing that record. A failed Codex
connection therefore does not send an otherwise ready installation back through
local setup; setup can finish when at least one AI Client is ready and signed in.
For an installation affected by an older failed Codex verification record,
rerunning the final local verification refreshes that record.

The sidebar shows the current User's Project inventory, including Conversations
captured from supported AI Clients, including previously managed Conversations.
The bottom of the sidebar shows history import progress on Home, in Conversations,
and in Recall activity. Select the progress ring to see a read-only summary.
The **Idle** row groups finished and idle AI Clients. With **New conversations
only**, connected AI Clients appear under **Idle** until they capture a new
Conversation. Imports with gaps or
errors remain visible individually. Select **Show more** to open
**Settings → History** for per-client details. When the sidebar is closed,
the same progress control appears above Recall activity in the navigation rail.

The ring counts fully searchable Conversations out of those found so far.
For example, **19/58 imported** means you can search all the imported history
of 19 Conversations, including their subagents. The total can grow as Koed
finds older history. Open the panel to see each active client's count and
the current date range. Koed lists partially imported and skipped Conversations
separately. When only summaries remain, a document with a clock replaces the
ring. The check mark indicates completion without gaps.

During **Capturing live**, a green **Live** label identifies each AI Client
with new Conversations waiting for Projection. While a named client is live,
the panel groups other importing clients under **Idle**. This only changes
the display. Warnings remain visible. Koed
keeps the live indicator briefly between batches and restores the import rows
when history resumes. Older servers can report live priority without naming a
client. The rows move without animation when reduced motion is enabled.

Stopping local services
leaves saved progress available for inspection.

The sidebar provides search, expandable Projects, and navigation history. On
narrow windows, it opens as a drawer. During startup and refreshes, the sidebar
keeps available rows visible and waits for the inventory before showing empty
lists. Service status and loading messages stay out of the lists.
**Projects** lists named Projects. Below it, **Anchors** lists every Git Anchor
and Folder with captured Conversations, including Conversations a named Project
also includes. **No anchor** lists Conversations that have no Git Anchor or
Folder, whether or not they belong to a named Project. Both headings stay
visible when their lists are empty.

On first start, the Chief of Staff Kin appears while Koed looks for past
Conversations and makes them searchable. Click the Kin to make it hop.
Drag it sideways to spin it. When Home is ready, choose **Start tour**.
To go straight to Home, choose **skip tour**. History import can continue
during the tour. The first step explains how Koed makes Conversations
searchable. If Projects and Anchors are still loading, you can read the first
step while you wait. The tour shows where to find Conversations and how to
create and customize a Project. Projects keep related Conversations together.
An Anchor adds existing and future Conversations from a folder or Git
repository. After choosing an Anchor, select **Save and continue** to save it
and reach the drag step. The tour then shows how to drag a Conversation into
a Project.

Open the highlighted **Capture and history** panel in the sidebar to continue.
It shows which AI Clients are active and which are idle. **Show more** opens
History settings. Choose **Next** to close the panel and continue the tour.

Open **Recall activity** to review requests from
your connected AI Clients. By default, Koed searches the Projects that contain
your current Conversation. You can ask it to search a specific Project or
search across Projects. Try a question in a connected AI Client. Choose
**Finish** to return to Home, or **Skip tour** when it appears. To see the tour again,
choose **Run setup again** in **Settings → General**. Finish setup to go
straight to the **Start tour** prompt.

In a wide window, drag the right edge of the sidebar to give titles more room.
You can also focus the divider and use the left and right arrow keys. Koed
remembers the width when you reopen the sidebar or restart Desktop.
To add a Conversation to a named Project, drag it from **Anchors** onto the
Project. Its icon and title follow the pointer, and the destination Project
highlights. After the drop, the Project expands and shows the Conversation.
You can still find the Conversation under its original Anchor.

Each Anchor expands to its Conversations like a Project. Outside search, only
one Project or Anchor is open at a time. An open group shows five Conversations
and a **Load More** button; the Projects and Anchors lists themselves load more
groups as their end comes into view, including when the first page fits without
scrolling. Select **Projects** to return to the Home view with the Project Kins.

**Projects** and **Anchors** start open and share the available height equally.
Drag the divider up or down, or focus it and use the up and down arrow keys.
Koed remembers the proportion when you resize the window or restart Desktop.
Double-click the divider or press Enter while it has focus to restore a 50/50 split.
Each list scrolls independently with its heading in view.

Use the chevron beside **Projects** or select the **Anchors** heading to collapse
a list. The other list fills the space. Collapsed headings stay at their
respective edges unless both lists are collapsed, when both headings sit at
the top. Reopening both lists restores the split. When one list is collapsed,
drag the divider down to reopen **Projects** or up to reopen **Anchors** at a
new height. You can also focus the divider and press the corresponding arrow key.
When both lists are collapsed, the divider stays inactive until you reopen a list.

Opening a Conversation from another group keeps the same Conversation
open. The clicked group sets the primary sidebar highlight, and other visible
copies are marked more quietly. On macOS, the sidebar toggle sits beside the
native window controls. The back and forward buttons align with the right
edge of the open sidebar.

Pinning a Conversation puts it first within its Projects and Anchors. Pinning
a named Project keeps it at the top of **Projects**. From a named
Project's ellipsis menu, choose **Pin Project** or **Unpin Project**; **Project
settings** is in the same menu. Pins are saved locally for the current account
and backend. They do not sync or change Project membership or access.

Navigation, Settings, and setup use the positive mark in light mode and the
negative mark in dark mode. The app and Dock use the color mark on an inset
white rounded square. The [app artwork](../apps/desktop/assets/koed-app-icon.svg)
supplies the native PNG and macOS ICNS assets. The macOS menu-bar icon uses a
monochrome template, so the operating system controls its contrast.

Following [ADR 0065](adr/0065-capture-and-recall-without-managed-conversation-execution.md),
V1 Desktop does not start, continue, or control Conversations. Users do that in
AI Clients. Pending managed Conversation intents and prompts remain stored but
are not replayed by V1 Desktop. Existing capture, inspection, and Project
organization remain available. Legacy managed execution APIs and background
workers are not retired by this UI change; descriptions of those workflows below
are historical, not V1 Desktop capabilities.

In **Project settings → Kin**, use **Appearance** to choose a body shape, colour,
and personality. Use **Accessories** to browse and equip items that require no
server unlock. The preview updates as you equip an item. Items that occupy the
same slot replace one another. Remove an item from the **Equipped** list.
Each Project starts with a look generated from its ID. Saving updates the Kin on
Home. The body shape, colour, and personality sync to compatible paired Personal
devices. Accessories stay on this Koed installation.

Project settings also manages names, Anchors, Conversation membership, and
Personal Device sync. The **Sync** page appears only when
`KOED_PERSONAL_DEVICE_SYNC_ENABLED` is `true`; Personal Device Sync is off by
default. Sync review remains available when Conversation membership
cannot be loaded. Settings blocks edits until a complete membership review loads.
**Save changes** keeps Project Settings open on the current tab and reloads the
saved Project so you can continue editing.
Dragging a Conversation to a Project moves its membership
from the source Project to the destination; other named memberships remain.
Before a move between Projects, Desktop checks the current Project catalog
and the Conversation's memberships. After Koed confirms a drop, the sidebar
can show the Conversation in its destination while the inventory reloads.
If you open Project Settings during that refresh, it waits for the updated
inventory before showing the Conversation list.
Folder and Git Anchor references stay intact unless the User explicitly removes
them in the move dialog or corrects them through source context settings. The
Conversation header shows Project, Git, and Folder tags; Folder tags use the
directory name with the full path available on hover. Projects are flat; nested
Projects are not part of this interface.

Team, scheduled jobs, the phone companion, attachments, and additional
memory-management controls remain outside this interface. Their stored data and
backend authority are unchanged.

The model and reasoning picker reads current AI Client capabilities. Existing
Conversations keep their execution owner, while a new Conversation can choose
a configured client. Managed execution, approvals, streaming, and draft recovery
use the existing controller with the new presentation.

Window graphics acceleration in **General → Graphics** is a local Electron
preference applied on the next app launch. It never changes embedding or privacy
inference acceleration. The menu-bar preference changes only the tray visibility;
existing service lifecycle and native menu commands are retained.

AI settings retain the existing single default AI Client, model, and reasoning
level for new Conversations. Available models and reasoning levels come from
client capabilities; separate defaults for each provider are not introduced.

A named Project without a Folder uses the existing independent-chat execution
context. Its captured Conversation is added through the existing versioned
Project membership commands; execution Folder identity is not rewritten.

### Home

Home is what the navigation rail's Koed button opens: a stage over existing
state. It never starts a Conversation; there is no new-chat composer. While Home
is mounted, it refreshes status every 15 seconds when the document is visible
and immediately when visibility returns. Hidden documents skip Home's periodic
refresh; other status refresh triggers remain independent. Ready states use one
gray stage: the AI Client keycaps along its top (no row at all when there are no clients, so the stage
closes up), then Kin in a spotlight that starts under the keycaps, above a
caption. Without Projects to show, the Koed Kin stands alone; the stage grows,
and the page scrolls, only when the caption needs more room than the window
leaves.

Home shows a spinner during startup. On a completed setup, Desktop can start
loading Projects when its startup checks confirm that local services and the
Desktop API Token are ready. Home and the sidebar can show the first named
Projects after verifying the current User. Diagnostics and the full inventory
continue loading in the background. Home gives services 30 seconds to start
before it shows recovery actions.
If services stay unavailable, Home shows a sad Kin and an outlined "Start Koed"
button. This delay applies only at startup. Background connection errors do not
appear above Home.

- **Attention** replaces Home only when the local API or its database is down,
  or Koed is stopped, because Projects cannot load. Other setup problems and an
  unhealthy Capture Hook show as a warning chip above the normal content. While
  Koed is stopped, attention shows one Start Koed step instead of each
  component's symptom; when the services are down it shows the same plain
  wording and Start Koed button, with the component's own message kept as
  hover detail. A problem
  offers its existing setup command, keeping that command's consent step, or
  its status message as manual guidance.
- **Quiet stage** shows when Projects have loaded and none exist. It offers to
  connect up to two detected AI Clients, the same step their keycaps offer.
- **Projects** shows up to seven named Projects with Conversations. Recent
  activity puts a Kin in the spotlight. Soft colour beneath each Kin groups
  its Conversations. Up to seven recent coins lie in front of a foreground
  Kin and up to three in front of a smaller Kin. The faded piles behind them
  give a sense of scale. They stay still and cannot be selected. Within each
  group the newest 24 Conversations stay unpacked. Older Conversations
  inactive for 30 days can form rolls of 20. At 14 rolls, ten pack into a
  chest of 200. Large piles show a sample.
  Select a Kin to preview its Project in the bottom bar. Double-click it or
  choose **Open Project** to see the full Anchor map, where rolls and chests
  can be opened. Drag a Kin sideways to spin it.
  The named Project preview can appear while Home is still loading loose
  Conversations and today's totals.
  Select a coin to preview the Conversation. If it belongs to several named
  Projects, their Kins and visible copies of the coin light up together.
  Today counts the Conversation once. Double-click a coin to open it.
  Throw a foreground Project coin and it settles in its own area, returning
  there after a wide throw. Its Project memberships stay the same.
  Counts are the stored captured events of the conversations the sidebar lists
  for the Project; subagent conversations are not listed on their own, so they
  are not counted either, and a Project with no listed conversation is left off
  Home (the sidebar still lists it). Conversations in no Project lie on the
  stage floor below the Kins. Hover or focus a coin for the Conversation's
  title and AI Client. A loose coin can be picked up and thrown. It flies with the flick's speed,
  tumbling, bounces off the floor with less height each time and off the
  stage's sides and top, slides to a stop and rests flat where it lands until
  Home is reloaded. With reduced motion a dropped coin lands at once. A held coin
  dragged over a Project's Kin rings it at once. After half a second there the
  Kin glows and says "Add to <Project>", and letting go adds the Conversation
  to that Project through the same organization path as the sidebar's
  drag-and-drop. The coin shrinks into the Kin, which hops, and a toast with
  Undo clears itself after five seconds; leaving the Kin first restarts the
  wait, and if the add fails the coin drops back to the floor and the toast
  says why. The Projects list is read again, up to three times, when
  the API reports that membership changed mid-read, as it does constantly while
  history imports; only a list that keeps changing reports that it changed
  while refreshing, with a retry.
  Ranking uses those conversations' latest activity, then name, then id.
  `conversation_events_changed` refreshes the summaries through
  `PersonalMemoryStore`; a rise in a summary's count plays one coalesced
  animation, so a missed or repeated change event never alters a count. Window
  focus refreshes status and Projects. Re-ranking is throttled and holds while
  the window is focused and the pointer is over the stage; the sidebar order
  is independent. Reduced motion keeps re-ranking without movement or tile
  drops.

- **AI Client keycaps** list clients that are detected or configured. Their
  health comes from the same reading as Settings: the client's integration
  check (`status.codex`, `status.claudeCode`, `status.pi`) and its
  `automatic_capture` readiness. A client needing attention also appears as a
  warning offering its existing repair command. A configured client stays
  listed when its snapshot is stale, shown as unsure; the version is shown for
  a detected client that is not connected. A detected client's keycap offers
  Connect (`setup_<client>`) and one needing attention offers Repair
  (`repair_<client>`), each after the same consent step and wording as
  Settings. Keycaps offer no actions while Attention is shown, since Koed must be
  running again first.

- While connected AI Clients read recent Conversations, Home keeps the spinner
  until a Project appears. Progress shows finished and skipped Conversations.
  If work stalls, Home shows a warning and a "Run diagnostics" button.
  Once a Project appears, Home shows Projects and progress remains in the sidebar.
  If processing ends without a Project, Home shows the quiet stage.
- **Arrivals** start after the initial inventory loads. A newly seen
  Conversation with recent activity can fly from its AI Client to a visible
  Project Kin and settle among its coins. The inventory supplies last activity
  times, so Home skips Project flights for activity more than two minutes old.
  Reduced motion skips the flight.

To replay the sidebar tour from a source checkout, quit Desktop and launch it
with `KOED_DESKTOP_TOUR=1 pnpm desktop:start`. Choose **Start tour** once Home
is ready. Skipping or finishing the preview preserves the saved tour state.
Reload the window to replay it.

Run `pnpm --filter @koed-labs/desktop test:browser:v1` for the isolated Electron
presentation and onboarding checks. The validation entry also provides sidebar
and Project management fixtures using the current production components. These
fixtures do not configure local AI Clients or certify a live model response or
performance measurement.

### Project and Conversation pages

The Project page opens with its live Kin, name, and the same three-dot actions
menu as the sidebar Project row. Use it to open Project settings or pin and
unpin the Project. The Kin reacts to pointer movement and spins when dragged,
as on Home. The **Summary** uses Project-wide evidence to describe the Project
and show recent priorities. One newest-first list shows the Project's
Conversations and loads older rows as you scroll. Pinned Conversations sit at
the top in the same order as in the sidebar.
Up to three recent rows open by default, and any captured Conversation can be
expanded while its activity loads. Expanded rows show the corresponding
Conversation summary, aligned with its title. The disclosure sits on the left,
and the row actions sit beside the title. Last-active dates and Recall markers
sit on the right. Each marker shows whether
Recall covers all, some, or none of its captured messages. Row status loads as
rows are added to the list. The Project's overall Recall status sits opposite
the **Conversations** title and connects to the row markers on the same rail.
An outlined marker identifies a row whose coverage
has yet to be checked or could not be checked. While the first check runs,
the heading says **Checking Recall…**. Hover, focus, or click the info button
to see counts of fully and partly available Conversations, any without Recall
coverage, and any with messages queued or processing.

A **Memory Question** link opens the existing Recall activity detail for the
recorded request. A Conversation with multiple recorded requests offers a
newest-first chooser. A request appears on a row only when Koed has that
Conversation's verified caller identity.

The Anchors panel sits below the Project header and above **Summary**. Its top row
shows Git Anchor and Folder chips and the count of Conversations added directly,
when present. The chevron expands the map inside the panel. It starts collapsed. Select a coin
to see its expanded Conversation row and select its title to open it. Select a
roll to see when its Conversations were last active, then choose **Unroll coins**
to scatter them into individually selectable coins. Select a released coin and
choose **Roll up** to gather its original group. Click the floor to clear the
selection. Selecting an Anchor on the map shows the Conversations it reaches.
Select an Anchor chip to open its group in **Project settings → Conversations**.
The **+1 direct** chip opens **Added directly**. Under **Anchors**, choose
**Add Anchor** and select an available Git Anchor or Folder, then choose
**Save changes**. **Add Anchor** appears when Koed has an eligible Anchor
that is available to add to the Project.

The Conversation page places the AI Client logo beside its title. A strip below
the header and above **Summary** shows Project membership, Git Anchor, and
Folder chips when available. The Conversation header and Project
Conversation rows share the sidebar Conversation actions. Each **Summary**
heading is followed by Refresh and a status showing **Up to date** or the count
of new eligible evidence items.
Refresh becomes available when Koed finds new eligible evidence or the
configured Memory Model has changed since the last summary. Summary generation
is manual. The cog opens **Settings → Summaries** for ingredients, prompt, and
model details.
The Kin popup shows the same saved Conversation summary alongside the last
captured request and reply. The popup refreshes on demand and uses the same
evidence and model checks. The settings cog opens **Settings → Summaries**.

The Conversation timeline shows the newest messages first. The status on the
right describes which captured messages are available for Recall. The info button appears when
details are available. It opens immediately and shows counts of captured
messages available for Recall, covered by LCM summaries, queued or processing,
or with unknown processing status. Pending work includes both Projection
and standard embedding jobs for eligible Memory Events and is counted once
per captured message. Recall checks transcript approval activity only for
requested, authorized Conversations. It still checks the exact sources of
eligible Memory Events and LCM Summaries, including linked approval activity
in another Conversation.
When all pending messages are newer or earlier than the available messages,
the status says so. The 60px column on the left shows the time on each row,
with the date above the first timestamp of each day. As you scroll, the
current timestamp stays at the top left until the next entry pushes it out.
The overall Recall marker shares the vertical rail on the right with the
message markers.
Green marks messages with verified searchable evidence in
Personal Memory, and grey marks captured messages with no verified search
coverage. Tool groups and messages whose coverage is unknown show a timestamp
and a neutral rail. Scroll to load earlier messages and their coverage. Open an
item's Source details to inspect its recorded content and metadata.

## Full desktop capabilities (baseline reference)

The following describes the original full interface retained for baseline
validation. Its hidden controls are not exposed by the current Personal
interface.

Koed Desktop presents Personal Memory, Personal chat, Team collaboration, and
Team-shared Memory in one application without merging their authority or
lifecycle. This document describes the User-facing model, supported workflows,
recovery behavior, accessibility contract, and tested performance boundaries.

Team collaboration is visible only when the Operator starts Desktop with
`KOED_TEAM_COLLABORATION_ENABLED=true`. When the switch is false or absent,
Desktop presents a Personal-only interface and removes Team navigation,
commands, sharing, connection settings, and cached Team routes from navigation
history. Retained Team data remains stored behind its existing authority and
lifecycle boundaries; disabling the UI does not delete it.

For service and authorization details, see
[Team Collaboration Architecture](team-collaboration.md). For runtime setup and
operation, see [Running Koed](running-koed.md).

On macOS, the Koed icon appears in the menu bar. On Linux and Windows, it
appears in the system tray. The system tray holds icons for running apps. On
Linux, the desktop environment controls where the icon appears and how you
open its menu. It needs support for StatusNotifierItem or a legacy system tray.

Select the Koed icon to open the Desktop window or bring it to the front. If
the icon is available, close the window to hide it. Desktop keeps your view
in memory while the window is hidden. Select the icon again to see the same
Projects and Conversations. Desktop loads updates in the background.
If the window has crashed or stopped responding, Desktop opens a new window
when you select the icon or the macOS Dock item.
A Conversation or AI Models request from Floating Kin stays pending while
Desktop replaces a window that stopped responding.

The icon menu shows how many local Koed services are running. It lists services
that are starting or stopped. It also lists services that need configuration,
are unavailable, or need attention. Use the menu to refresh the status, open
Desktop, or quit Koed. If you stop Koed outside Desktop, for example with
`koed stop`, the menu and the Desktop status view show `Koed is stopped`.
Select `Start Koed` to start the services again.

Select `Quit Koed` from the icon menu to quit Desktop. Desktop also stops local
services that it started. If Desktop connects to an instance that the installed
`koed` command started, that instance keeps running after Desktop quits. Open
the Desktop status view for details about setup and AI Client connections.

General settings includes **Launch Koed at startup** in packaged builds. It is
off by default and uses the operating system's login registration rather than
Koed configuration. When enabled, a login launch starts the managed runtime and
indicator without opening the Desktop window. A manual launch, deep link, or
indicator action opens the window normally. Linux support targets desktop
environments that implement XDG autostart. The setting reports macOS approval
requirements and changes made later through operating-system settings.

## Information Model

The left rail changes the current principal:

- **Personal** is private to the current local User. It contains Personal
  Memory, Projects, Captured Sessions, Personal Notes, and Personal channels.
- A **Team** is a remote identity and membership boundary. Its navigation
  contains people, Team-scoped direct messages, and Workspaces.
- A **Workspace** is the Team subdivision that contains channels and
  Team-shared Memory.

Every main view includes a scope line. Personal routes say `Private to you`.
Team channels identify the Team and Workspace. Team direct messages identify
the Team. Shared Memory identifies the owner, active representation, freshness,
and destination Workspace.

Captured Sessions and Shared Memory are stored Memory, not chat:

- A Personal Captured Session renders its ordered User, AI Client, tool, and
  invalidation events.
- A shared Captured Session renders exactly one authorized representation:
  Memory Events, LCM leaves, or LCM rollups.
- The companion discussion beside a shared source is Team chat. It does not
  become part of the shared source or appear as an ordinary channel.

![Personal Captured Session](assets/desktop-ui/personal-memory.png)

## Rich Content And Agent Activity

Personal Captured Session Memory Events and Team Chat messages use the same
secure GFM presentation. It supports headings, nested ordered and unordered
lists, task lists, strikethrough, blockquotes, tables, inline code, and fenced
code. Long code lines and tables scroll inside their own bounded surfaces. A
fenced code block includes a keyboard-accessible copy control with visible
success or failure feedback. Copy and external-link actions always use the
Desktop platform adapters.

Tool Memory Events use a display-safe projection created by trusted Desktop
main-process code. The renderer can receive only a semantic category, label,
bounded preview, allowlisted tool name, status, call identifier, and optional
source patch. It does not receive arbitrary event metadata, credentials,
authorization headers, URLs, or remote authority. Consecutive tools remain in
one **Agent activity** group whose summary identifies commands, file reads,
searches, file changes, and other tools.

Codex guardian decisions with the exact bounded approval-result shape render as
an **Auto approval** row. A leading status icon communicates the outcome, with
compact risk and User authorization signals aligned beside the title and the
rationale presented as prose below. Arbitrary JSON does not receive this
treatment, and Inspect continues to resolve to the original Memory Event.

When a Codex approval-review prompt contains a serialized transcript, Desktop
receives a bounded display-only projection from trusted code. Nested messages
and tools enter the same top-level rich message and Agent activity timeline as
ordinary captured records; ingestion provenance does not select a second card
style. When the approval-review guardian has its referenced parent
Conversation, Desktop suppresses the duplicate guardian Captured Session and
shows the canonical parent Conversation. The bounded projection remains a
fallback for orphaned or legacy records. Projected rows are presentation only
and do not become independent Memory Events or recall evidence; the original
approval request remains retained as inspectable source provenance.

An authorized Shared Memory Events representation enters that same conversation
presentation. The local edge adapts the already-redacted representation items
to the User, AI Client, Agent activity, source-diff, and Auto approval display
contract before they reach React. It does not read the owner's canonical
Personal Memory rows to do so. This local projection keeps the presentation
compatible with older Team backends while preserving the Shared Memory
authorization and representation boundary. LCM leaf and rollup representations
remain summary presentations rather than being made to look like source
conversations.

File-changing tool events recognize Codex patches and standard unified diffs.
Desktop reports per-file additions and deletions, keeps file headers visible,
and permits one file body to be expanded at a time. Unsupported patches keep a
bounded, explained raw-text fallback so no captured content is silently lost.

![Personal source changes](assets/desktop-ui/personal-formatting-diffs.png)

## Named Project setup

A named Project has a compact header with its name, Conversation count, an
icon-only setup button, and a three-dot Project actions menu. Both buttons use
the same standard header size. **Edit** opens the Edit Project dialog with a red Remove Project button;
**Sync** opens sync details when that capability is available. Sync details
retains its conflict and pending-source review controls. The header does not
infer a successful sync from the presence of local data.

Project setup is closed by default. Its transfer card opens in a centered modal
dialog over the application window, independently of the detail column width.
It leaves the underlying Conversation list and empty-state text in place.
Closing the dialog returns focus to the setup button; closing Edit or Sync
returns focus to Project actions. Setup cannot close during a membership write.

The transfer card replaces the separate Git Anchor and Folder inclusion dialogs.
Its left pane browses recorded Git Anchors or exact Folders. A row's caret drills
from a Git Anchor to its recorded Folders and then to Conversations. Breadcrumbs
return to earlier levels. Folders are joined through actual source bindings,
not equal directory paths; matching paths on different devices remain distinct.
Conversations without a recorded Folder remain reachable under Other Conversations.

Checkboxes select items separately from navigation. The right arrow stages Git
Anchor rules, exact-Folder rules, or direct Conversation inclusions. Selecting a
Folder beneath a Git Anchor still creates an independent exact-Folder rule;
the browsing filter does not add a Git restriction to that rule. Existing and
future matching Conversations follow inclusion rules, while direct inclusion
applies to one Conversation. At the right pane's root, the left arrow stages
removal of selected inclusion reasons; overlapping reasons remain intact.

The right pane has All, Git Anchors, and Folders selectors and matching caret
navigation. Included Git Anchors drill into recorded Folders, then effective
Project Conversations. The Folders selector also exposes Folders covered by Git
Anchor rules. Derived Folder groups are navigation only. Selecting a Conversation
inside a rule and pressing the left arrow stages a Project exclusion, keeping the
parent rule. That exclusion blocks every inclusion reason for that Conversation
in this Project. Existing exclusions remain absent from this drill-down; Add back
continues to require the existing membership review.

Cancel, the close button, and Escape discard the draft. Confirm saves it and
closes on success. The setup title is available to assistive technology but hidden
visually; the header contains only the close button. Row carets have no visible
border, and included rows omit Rule and Direct badges.

Both panes have a fixed height and scroll independently. Selecting rows and
refreshing inventory preserves scroll position; navigating to a different source
level resets only the pane being navigated. Narrow windows stack the panes and keep each
list independently scrollable. There is no separate list or explanatory footer
beneath the lists; the card footer contains Cancel and Confirm. Asking remains
on the Ask page.

Confirm starts with the Project version captured when setup opened. Each write
uses the version returned by the preceding successful write and stops at the
first failure without replay or rebasing. Partial success is reported and
inventory is refreshed. After any failure, Confirm is disabled until the User
closes and reopens setup. Cancel does not reverse writes already saved by a
partially successful Confirm. Source context, Capture Policy, and Team sharing
are independent of these controls.

## Conversation Project and source cards

The Conversation dropdown uses plain icon-and-text menu rows for **Add to Project**
and **Correct source context**. **Create Project** uses an outlined button in the
checklist card.

**Add to Project** opens a checklist of named Projects for the selected
Conversation. Each checked row reflects reviewed effective membership. A caret
shows all current inclusion reasons and keeps the separate direct-inclusion
controls available. Folder reasons identify their device and profile.

Checking an ordinary Project stages a direct inclusion. Unchecking a direct-only
membership stages removal of its direct inclusions. Unchecking membership through
a Git Anchor or Folder stages an exclusion for this Conversation, retaining the
rules. An excluded Conversation first opens its membership review; Add back
stages clearing that exact exclusion revision and a direct inclusion. Pending or
conflicting synchronized exclusions retain their Sync review requirement.

Cancel, close, and Escape discard the draft. Confirm rechecks every affected
Project against its reviewed opening version before writing. Each subsequent
write uses the returned version, and the first failure stops the batch. Partial
success is reported; reopening is required before another save. Inventory
refreshes cannot silently replace draft versions or exclusion revisions. Creating
a new Project remains a separate explicit action in its own dialog.

**Correct source context** opens the Compare card. Git Anchor and Folder tabs
select one attribution axis at a time. The current value and recorded original
sit beside the proposed correction. Targets retain exact source identities;
Folder labels distinguish their device and profile. Synchronized conflict
candidates remain available, and pending source context blocks correction.

Review changes obtains an authoritative before/after preview and Project impact.
The primary action then becomes Confirm, which applies that review ID and source
revision and closes on success. Changing either the axis or target clears the
preview. A stale review requires a fresh preview; there is no automatic retry.
Cancel, close, and Escape discard the proposed correction without applying it.
Direct Project inclusions and existing exclusions are unaffected by correction.
Both cards scroll their content within the window while keeping their Cancel and
primary action footer visible.

## Core Workflows

### Start Or Resume A Managed Conversation

From a Project, **New** opens a compact launch form populated from the local
edge's current AI Client capability snapshot. The User chooses the AI Client
instance, model, available reasoning effort, and an exactly supported
permission mode. Runner placement is explicit even when only **This device**
is available. Unavailable instances and unsupported modes cannot be selected.

Opening a Captured Session resumes its existing provider Conversation with the
persisted launch choices. Koed shows a recoverable error when exact resume is
not possible and never substitutes a new provider Conversation. The prompt
composer restores an encrypted device-local draft, saves edits without putting
them in renderer storage or Memory, and clears the draft only after the command
is accepted.

### Connect A Personal Device

On a joining Electron installation, open **Devices → Connect to an existing
device** and copy the request link. On the existing Authority-hosting Electron
installation, open **Devices → Add device**, paste it, review the device, and
confirm **Add device**. A joining SSH-only installation produces the same link
with `koed pair`. See [Connect Personal devices](device-pairing.md).

The request expires after ten minutes and uses encrypted private LAN/Tailscale
transport. Neither paste nor inspection alone enrolls the joining device.
Connected state requires signed enrollment and durable local reconciliation.
Joined replicas direct the User to the original Authority host to add devices.

**Set up device sync** creates the first group without a recovery-file download
or recovery-code step. If every enrolled installation is lost and no optional
recovery kit was exported, the group cannot be recovered. Older invitation
redemption remains supported for compatibility, but is not the primary flow.

### Find And Share A Prior Decision

1. Select Personal, then open a Project and Captured Session.
2. Review the stored Memory Events and any invalidation labels.
3. Choose **Share to Workspace**.
4. Select the exact Team, Workspace, and representation.
5. Review the source preview. Koed does not silently substitute another
   representation when the requested source is unavailable.
6. Confirm one exact in-app review. Koed records source-owner consent and
   creates the Share Grant as one recoverable bundle; raw Memory Events may
   elevate that exact decision to browser Step-up.
7. Open the resulting entry under the destination Workspace's Shared Memory.

Project-to-Workspace mapping may suggest a destination, but it never grants
access. The share dialog lists every currently writable authorized Workspace.
A newly captured Personal session is immediately eligible when such a
Workspace exists. Desktop derives the initial `not_started` source identity
from the stable Captured Session id instead of waiting for a separate
collaboration snapshot refresh.

### Use Team Chat

Select a Team, then a Team-scoped direct message or Workspace channel. The
composer scope line states the audience. Sends use a durable client idempotency
key. Pending and failed sends remain inspectable in the Inbox; retry does not
create a second logical message.

Opening a thread does not clear unread state. Koed marks it read only after the
last unread row is visible while the window and document are active. Personal,
Team, Workspace, and channel badges use the resulting server-authoritative
unread counts.

Outgoing messages use aggregate receipt icons. One grey tick means sent, two
grey ticks mean delivered to every original recipient, and two green ticks mean
read by every original recipient. Recipient-level activity is not exposed.

### Review Shared Memory Together

A Shared Memory route shows the authorized source and companion discussion in
parallel. At narrow widths it becomes accessible **Source** and
**Discussion** tabs. The source header states:

- owner;
- active representation;
- snapshot or continuous mode;
- current, pending, stale, unavailable, or revoked state; and
- destination Team and Workspace.

The Personal Shares view continues to list an owned Share after the owner loses
Workspace Access. It marks Workspace content unavailable, disables content and
detail actions, and keeps revocation available without exposing the source
preview or companion discussion.

Memory Event bodies and LCM summaries use the same secure rich-text renderer in
the Shared Memory route and the source-owner consent preview. This keeps
headings, lists, tables, links, and fenced code consistent before and after a
source is shared.

Only an authorized source-owner flow can change representation or revoke the
Share Grant. Higher-fidelity cached content is purged immediately when the
grant, Workspace access, Team membership, backend, or remote identity changes.

![Shared Memory with companion discussion](assets/desktop-ui/shared-memory.png)

### Recover From Failure

Personal remains usable when Team connectivity fails. Team routes show
reconnecting or unavailable state and never render stale protected content as
current. Recovery actions are explicit:

| State                                 | User-facing action                                      |
| ------------------------------------- | ------------------------------------------------------- |
| Team Backend unavailable              | Reconnect from Team Connection                          |
| Team access revoked                   | Re-enroll or use another authorized identity            |
| Failed message                        | Retry, copy, or remove the local failed item            |
| Pending message                       | Wait or inspect; removal is unavailable during delivery |
| Share source unavailable              | Restore source/sync authority, then retry review        |
| Shared representation stale           | Retry updates or inspect the last authorized state      |
| Native review waiting                 | Review the authoritative consequence or cancel          |
| Step-up waiting                       | Return to browser approval or cancel                    |
| Action Grant denied, expired, or lost | Start a new exact action                                |
| Captured Session load failed          | Retry without discarding the current selection          |

Disconnecting or changing the Team Backend clears Team drafts, outbox state,
history, recents, selections, Inspector content, cursors, and protected labels.
It does not clear Personal content.

## Action Grants

Protected Desktop operations use a backend-selected tier and one exact Action
Grant. The renderer cannot select or downgrade the tier:

1. **Direct** executes the explicit control with no second ceremony.
2. **Native review** presents the backend-authored title, details, and
   consequence in Desktop, then sends an exact approve/cancel decision.
3. **Step-up** opens the Team Backend's API-hosted, independently authenticated
   browser confirmation.
4. **Bundled stages** retain separate records and audit while sharing the one
   User decision for the surrounding workflow.

Shared Memory preview is Direct. Initial sharing and fidelity changes bind
consent to one Pending Share acceptance. They never prompt for consent as a
standalone stage. Workspace Access selects edit a visible local draft.
**Review and apply** shows each changed value before Native review or Step-up.

The status surface distinguishes native review, browser Step-up, approved, applying, complete,
canceled, denied, expired, and failed. Completion is shown only after the
authoritative mutation and resulting snapshot both succeed. Approval URLs and
reusable credentials never enter renderer state.

## Accessibility

Desktop supports keyboard-only navigation and keeps familiar controls in the
tab order. Team discs use a roving tab stop. Dialogs trap focus and restore it
to the invoker. The Shared Memory divider supports arrow-key resizing, while
the narrow layout exposes a real tablist.

Virtualized timelines report visible ranges and preserve prepend anchors.
Message actions remain available from keyboard focus and an accessible menu,
not hover alone. New activity, send state, connection state, and Action Grant
state use deduplicated live regions. Reduced-motion and forced-colors
preferences are respected.

The supported layout has been checked at 960px minimum width, 200% zoom, long
labels, light and dark themes, and narrow Shared Memory layouts. Normal and
muted text meet WCAG AA contrast against their tested surfaces.

![Narrow Shared Memory discussion](assets/desktop-ui/shared-memory-narrow.png)

## Performance Boundaries

The Desktop validation fixture enforces these budgets:

- opening a 10,000-event Captured Session must commit its first frame in under
  100ms;
- Team and Workspace context switches must commit in under 100ms;
- a 10,000-row timeline must mount no more than 250 event elements;
- Personal Memory keeps at most 32 warm details for 15 minutes;
- Personal Memory follows the authenticated graph event stream: affected
  Captured Session details are invalidated and the Project index is refreshed
  silently with burst changes coalesced in the renderer. The stream is owned by
  Electron main, so API Tokens never enter React and no periodic refresh is
  used;
- prewarming is limited to 10 recent Captured Sessions with concurrency 2;
- long chat and Memory timelines preserve scroll anchors while paging; and
- pane resizing, 200% zoom, and narrow-window transitions must not create
  document-level horizontal overflow.

These budgets cover renderer work and state growth. Network and embedding
latency are presented as operation state rather than freezing navigation.

## Security Boundary

The renderer receives schema-validated view DTOs through allowlisted preload
IPC. It does not receive API Tokens, upstream device credentials, provider
tokens, browser cookies, approval URLs, general HTTP authority, or decrypted
offline Team caches. Team content is held only while its authority is current.

Markdown uses GFM without raw HTML, permits only safe link protocols, disables
remote images, and rejects oversized input. Clipboard and external-link actions
go through narrow platform adapters. External navigation rejects non-HTTPS
destinations except explicitly supported local development origins.

Renderer restart, replay, backpressure, authorization loss, stale events, and
unknown revocation subscriptions are fail-closed. A revoked or unrecognized
authority purges Team state before another snapshot can render.

The Personal area also provides the protected Ask and Notes workspaces. See
[Personal Ask and Notes](personal-ask-and-notes.md) for the durable workflow,
Local AI Runtime boundary, Recents behavior, and Notes presentation.

![Team channel in dark theme](assets/desktop-ui/team-channel-dark.png)

## Validation

The deterministic Desktop browser fixture and packaged renderer smoke cover
scope comprehension, long content, responsive behavior, themes,
accessibility, secure Markdown, Action Grant states, durable send failures,
reconnect/replay/backpressure, authorization loss, and protected-state purge.
The Team SaaS synthetic fixture covers backend authorization and Shared Memory
truth. See [Collaboration Launch Validation](collaboration-launch-validation.md)
for the broader launch workflow.

The retirement parity fixture also covers nested and oversized
Markdown, every tool category, grouped activity, multi-file and malformed
patches, keyboard focus, light and dark themes, 200% zoom, reduced motion,
forced colors, and the 10,000-event performance budgets. Desktop owns this
rendering path and has no dependency on the retired browser app.

## Optional account menu

When accounts are enabled, the navigation rail shows a profile badge.
Its menu offers sign-in, sign-out, and cancellation of a sign-in attempt.
Source builds disable accounts and hide the badge by default.

Electron main reports account availability and sends read-only profile data to
the interface. Provider tokens and callback URLs stay in Electron main.
Local startup and service health do not depend on account availability.
See [Desktop accounts](desktop-accounts.md) for configuration and behavior.
