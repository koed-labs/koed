# Connect Grok Build

Koed connects to the unified Grok Build CLI on Linux, WSL and Apple silicon
Macs. On Apple silicon Macs, Koed can also connect to the Desktop editor.
One onboarding checkbox covers all detected installations.
New connections use your Koed history range. During onboarding, Koed waits
for you to confirm the range before it imports earlier Conversations.
See the [test results](#evidence-and-open-tests) and the [AI Client guide](adding-an-ai-client.md).

Grok Build Desktop and Cursor share `~/.cursor`. A User registration can
affect both applications. When you allow Desktop Historical Import,
Koed treats compatible Cursor Conversations as Grok Build Desktop history.

## What Koed can save

For live Capture, use the unified CLI or the chat panel inside the
Grok Build editor. Open one local Folder and start a new Conversation.
On macOS, press Shift+Command+L in the editor to start a new Agent.

The separate Agents Window did not write a local transcript in our test,
even with **This Mac** selected. Its hooks ran, but Koed could not save
the turn. Reconnecting the same installation cannot supply a missing
transcript. Historical Import does not recover these turns.

Capture saves eligible turns as Personal Memory. A turn includes a request,
its final response and supported tool calls. Koed links results when the
transcript supplies them with matching call IDs. Arguments and output can
include commands and file contents. The Conversation shows tools collapsed.
[Short previews](raw-ingestion-projection.md#personal-tool-activity) are searchable.
The Capture Hook signals the Transcript Watcher.
The watcher reads only the range for that turn. Koed skips incomplete turns
and requests with more than one Folder.

Recall retrieves evidence from Memory. The MCP Server gives Grok Build
access to `memory_answer` for the Personal Projects of the calling Conversation.
Koed also provides tools to collect or cancel a pending answer and read
the sources for a completed answer.
[Call binding](personal-project-recall.md#grok-build-call-binding)
ties each request to the correct Conversation.

Koed records permission for each installation. It keeps the CLI and Desktop
sources distinct in Projects and Conversation timelines.

| Installation | Files that Koed updates                                   | Transcript directory              |
| ------------ | --------------------------------------------------------- | --------------------------------- |
| Unified CLI  | `$GROK_HOME/config.toml` and `$GROK_HOME/hooks/koed.json` | `$GROK_HOME/agent-host/projects/` |
| Desktop      | `~/.cursor/mcp.json` and `~/.cursor/hooks.json`           | `~/.cursor/projects/`             |

The CLI uses `~/.grok` by default. For a custom profile, set `GROK_HOME`
to the same absolute directory for Koed and Grok Build.

Grok Build runs its own Conversations. These sources do not support Managed
Conversations, remote Capture, Team source access or Personal Device Sync.

## Choose a Memory Model

Connect the unified CLI and sign in. In onboarding or **Settings → AI models →
Memory Model**, select **Grok Build** as the AI Client. Choose a model from
the list that the CLI reports for your account.

Koed checks reasoning options for each model. With [Grok Build Plus](https://docs.grok.com/build/agents-window/models-and-pricing),
[Grok 4.7](https://docs.grok.com/build/agents-window/models/grok-4-7) shows
**Medium (fixed)**. If your account offers several levels, select one or
leave **Default** to let the CLI choose. When the CLI reports no options,
Koed shows only **Default**.

During discovery, Koed runs `grok models` in a temporary profile. The unified
CLI lists model IDs and writes their options to `agent-host/models_cache.json`
under that profile. Koed reads the `reasoning_effort` or `effort` values for
listed models and discards the file. This file format can change across CLI
versions. If Koed cannot confirm a saved explicit level before a task, it
stops the task. Reopen **Memory Model** to refresh the list and choose again.

Saving applies to Memory Answers, Project and Conversation summaries,
LCM Summaries, session titles and Curated Memory reviews. These requests use your Grok account and can use subscription
quota. Connecting Desktop alone lets you keep using another Memory Model.

The [local runner](../packages/mcp-server/src/grok-build-memory-runner.ts)
runs each turn in an empty temporary Folder with a separate home directory.
It uses the connected CLI profile for sign-in. It disables native tools,
web search, subagents and native memory. Koed checks the model ID and JSON
response before accepting a result. For Memory Answers, the model can
request evidence through the tools Koed provides for that task. Koed checks
each request and supplies the result in a new turn. It removes the temporary
files after each turn.

## Connect Grok Build

1. Install [Grok Build CLI](https://docs.grok.com/build/overview) or the Desktop editor.
2. Open each installation that you want to connect.
3. Sign in to Grok Build.
4. Open Koed Desktop. For a source build, follow the [Quickstart](../README.md#quickstart).
5. During onboarding, select **Grok Build** to connect all detected installations.
6. Choose **Connect** and review the results. If one installation fails,
   choose **Retry failed** or **Continue** with the working installation.
   Confirm your history range.
7. To change a connection later, open **Settings → AI models** and use the
   Grok Build row. Connect adds any missing installation. Disconnect and
   Historical Import apply to all connected installations.

For a source build, you can also connect from a terminal with the same
account and `KOED_HOME`. The commands below target the CLI. On Apple silicon
Macs, add `--desktop` to include the editor or use `--desktop` alone.

```sh
pnpm koed setup grok-build --cli --json
pnpm koed check grok-build --json
```

Restart each selected installation. Review the Koed MCP Server and hook
permissions in Grok Build. Leave native approval prompts on.

The report lists each installation separately. The `version` field shows the
detected version when available. The `profileKind` field identifies the default
CLI profile, a custom CLI profile or the shared Cursor profile. Koed omits
the local paths from this report.

`installed` means that Koed
found the application and profile. `connected` means that Koed recorded consent.
`configured` means that the Koed entries match. Koed also inspects the effective
CLI registration. Only a real request can demonstrate that Desktop permits the call.

### Linux and WSL

Use [Koed’s Linux requirements](../README.md#quickstart). In WSL, install
and run Koed and Grok Build CLI inside the same Linux distribution. Keep
`KOED_HOME`, the Grok profile and your checkout on the Linux filesystem.
Sign in from that distribution before connecting.

```sh
command -v grok
grok --version
```

Look for a Linux path and `[unified]` in the version. Koed searches absolute
directories in `PATH`, then `~/.local/bin`. In WSL it skips Windows drive
paths such as `/mnt/c`, rejects links to Windows executables and requires a
Linux profile. Run the setup and check commands above. Confirm that the CLI
reports `installed`, `connected` and `configured`. Desktop stays undetected.

## Test Historical Import

For the tests below, use a separate local account with disposable Folders
and made-up Conversations.

Before connecting, save a complete Conversation in a single local Folder.
Use the CLI or the editor chat. Give the Conversation a unique test fact.
Keep it closed until the import finishes. If you already connected, choose
an older Conversation that you have not resumed since Connect.

1. Connect with a history range that includes the test Conversation.
2. Open **Import status**. Check the combined **Grok Build** counts.
   Desktop includes compatible Cursor Conversations.
3. Check the completed and skipped counts. Indexing can take time.
4. In **Settings → AI models**, open the Grok Build menu. Choose **Stop import**
   and check that import stops for each connected installation. Koed keeps
   saved Memory and continues live Capture.
5. Resume an imported Conversation and send a new request. Check that the
   earlier messages and the new turn appear together once.

If you choose **New conversations only** on a new connection, changing
History to a date range starts the import. **Stop import** keeps it off
across range changes, restarts and Repair. Older connections with no recorded
history choice also stay off. Choose **Import history** to start the import.
Koed uses each installation’s original connection date.

If a Capture Policy disables one Conversation or requires approval, Koed skips
that Conversation and continues with the next one. A Capture Pause or a
restrictive Project policy can put the import on hold. Koed checks again
before it continues.

On Apple silicon Macs, add `--desktop` to the setup commands to manage both
installations together.

```sh
pnpm koed setup grok-build --cli --import-history --json
pnpm koed check grok-build --json
pnpm koed setup grok-build --cli --without-history --json
```

The report shows `historyEnabled`, the original connection date in
`historyBefore` and the latest `historyProgress`. The history range in
Koed settings also applies. Expanding that range may include more Conversations
while permission remains active.

Koed selects local transcripts last active before the original connection.
It skips files that changed since the connection, including Conversations
you resumed later. Each file needs one recorded local Folder and a
supported transcript format. If a request has no final reply or Desktop
reports an unsuccessful ending, Koed can import complete turns before it.
It skips that request and the rest of the snapshot. If the first turn is
incomplete, Koed skips the Conversation. Koed accepts up to 4 MiB and
500 turns per Conversation. Desktop needs a matching
local workspace header. A Conversation visible only in the Agents Window
cannot supply the missing transcript. See [how Koed checks the files](raw-ingestion-projection.md#grok-build-historical-import).

Koed accepts UTC timestamps and local times with a numeric UTC offset,
such as `(UTC+1)` or `(UTC-3:30)`. It converts each turn to UTC before
checking the order and the Conversation’s start and end times. If a
timestamp is missing, unsupported or inconsistent, Koed skips the entire
Conversation. Open **Import status** and choose **View reasons** for details.

If an earlier version skipped local times, choose **Stop import** and then
**Import history** to scan eligible Conversations again. This keeps the
original connection date.

### Check Project membership

Grok Build records a working directory and timestamps. For both CLI and
Desktop history, Koed Desktop can use this evidence to match a Conversation
to a Git Anchor that a Project already uses. The checkout and its Git
directory must predate the Conversation. Koed checks the remote and the
local import before it applies the match. It preserves the original source
records and any User correction. See [how Koed checks Git Anchors](organizing-conversations.md).

To test this, use two repositories with different remotes. Save a different
release code in each before Connect. After Connect, start a new Conversation
in each repository to let live Capture establish the Git Projects. Import
the earlier Conversations. Check that each joins its Project through the Git
Anchor, then use the Recall prompt below in a fresh Conversation in each
repository. Compare each citation with the **imported** user message.

If a Conversation stays under **No anchor**, look for a missing checkout,
a repository without a remote or a Project without the matching Git Anchor.
If you added the remote while Koed was open, reload the Koed window.
Wait for Koed to scan the Folders again.
Use **Add to Project** to include the Conversation without changing its
source context. Koed never infers an exact Folder from the path alone.

## Test Capture and Recall

Prepare two unrelated Projects with one Folder each. Use distinct Git
repositories with no shared remote. Keep both Projects free of other
Conversations. Repeat these steps for each installation with new test facts.

1. In Project A, tell Grok Build that the release code is ORCHID_42.
2. In Project B, tell Grok Build that the release code is LILAC_21.
3. Wait for each Conversation to appear once in its Project in Koed.
4. Restart Koed.
5. In a new Conversation in A, ask Grok Build to use the prompt below.
6. If Grok Build asks for tool access, review the tool and its arguments.
7. Compare the citation’s `sourceId` with the Memory Event ID for the fact in the first Conversation in A.
8. In Koed Desktop, make sure that the citation opens the first Conversation in A.
9. Repeat the question in B.
10. Make sure that the answer cites only B.
11. Repeat with the other installation as the caller.

> Use Koed memory_answer with search_domain=project and delivery_mode=blocking.
> What release code did we choose? Return the code and the full sourceId
> of the original message. If the answer omits the ID, use
> memory_answer_evidence with the same task_id to read the source.

On Desktop, use `bind_call="current"` if Grok Build asks for the value.
If a call times out or fails validation after an update, open Customize →
MCPs → koed and select Reload even if the server shows Connected.
The Agents Window can run a separate Koed connection. Reload it there too
if the editor still fails. Wait for all four Koed tools to appear.
If you already received a task ID, collect that task before starting another request.

Repeat the test with `delivery_mode=non_blocking`. Save the returned `task_id`.
Use it with `memory_answer_result` and `wait=true`. For additional sources,
follow the [evidence instructions](durable-memory-answer.md#evidence-delivery).
Compare the source IDs with the original messages again.

Start another non-blocking request. While it is pending, use
`memory_answer_cancel` with its own `task_id`. Collect the task again.
If it finished before cancellation, repeat the cancellation test with a new request.
If Grok Build reports a usage limit, record the last completed step.
Resume after the limit resets.

Run the [remaining native tests](adding-an-ai-client.md#test-the-installed-client)
for Capture Pause, denied Folders and Disconnect. Also try a rejected tool
call and two simultaneous Conversations in the same Folder. The rejected
call must return no Memory. Each accepted call must cite its own sources.

When you select Grok Build during Desktop onboarding, Koed can replace
MCP Server entries and Capture Hooks generated by a previous Koed installation
in the selected profiles. Koed verifies each installation separately before
granting access. It preserves unrelated servers and hooks, including Cursor
settings shared with the Desktop editor. Customised entries can block setup.

## Repair and Disconnect

If a hook disappears or Koed reports a stale launch path after an upgrade,
select **Repair** in the Grok Build row. Restart Grok Build and run Check
again. Repair keeps the original history cutoff and import choices. If another
entry uses the name `koed`, inspect the conflicting entry before you retry.
Koed leaves conflicting entries in place. Repair cannot grant access
to another installation. On Apple silicon Macs, add `--desktop` to include
the editor.

```sh
pnpm koed repair grok-build --cli --json
pnpm koed remove grok-build --cli --json
```

Disconnect revokes access for all selected installations in one step, even
if one registration is damaged. Koed then removes matching entries. If removal
fails, inspect the reported installation for remaining entries. Restart
Grok Build after removal. Make sure that a new turn creates no Memory.
Another authorized client can still recall earlier Memory.

## Evidence and open tests

The [platform tests](../packages/koed-server/src/grok-build-platform.test.ts)
use a simulated CLI to check discovery, registration, status, Repair,
history controls and Disconnect. They also simulate a WSL environment.

On 17 December 2026, we ran the unified Grok Build CLI 2.0.21 in offline
Linux x64 and arm64 containers. Both passed setup, registration checks,
turning Historical Import off and on, repairing a missing hook and
Disconnect. We repeated setup and removal with a custom Linux profile
and simulated WSL environment variables. These checks used disposable
profiles without signing in. They did not import Conversations or run on
a Windows host.

Signed-in tests on native Linux and WSL remain open. On each host, run
[Historical Import](#test-historical-import), [Capture and Recall](#test-capture-and-recall)
and [Memory Model selection](#choose-a-memory-model) with the Linux CLI.

On 16 December 2026, we tested Grok Build with a Plus account on
macOS 26.6.2 on Apple silicon. We do not know the minimum versions.
Earlier attempts on the free plan reached a usage limit.

| Installation           | Signed-in result                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Unified CLI 2.0.21     | Both answers included the correct code and Memory Event ID.                                                                           |
| Desktop editor 3.34.23 | Both answers included the correct code and Memory Event ID after we reloaded the MCP Server. Desktop asked for approval on each call. |

Each installation used two disposable Git repositories and two unique
codes. The built Capture Hook recorded signals. The test ran the
Transcript Watcher on those signals with an authenticated local API
and a disposable PostgreSQL database. A test wrapper limited Desktop hook processing to
the two test Folders.

After we restarted the test services, we asked the same question in
four new Conversations. The local test runtime used fixed embeddings
and Codex as the Memory Model. All four citations matched the stored
Memory Events in the original Conversations. No answer, evidence or
citation included another Project’s code or source ID.

These tests covered blocking Recall. We compared IDs directly. We did
not test citation links in Koed Desktop.

In a separate test, the running Koed background service captured one
turn each from CLI 2.0.21 and the Desktop editor in 3.35.4. Both
Conversations appeared in the query that supplies Recent Conversations.
The Agents Window in 3.35.4 sent a [completed event without a transcript](raw-ingestion-projection.md#grok-build-observations).
Koed saved no Memory for that turn.

We copied four CLI and ten Desktop editor transcripts from disposable
Plus test Projects into isolated profiles. We stopped each import after
its first Conversation and restarted the coordinator. The local API and
PostgreSQL recorded 14 Conversations, 28 messages and 28 Memory Events.
We simulated queue availability. On a second run, all 14 imports supplied
the required start and directory evidence. We used test Git Anchors to
verify Project membership through the database review and apply steps.
This replay did not check the age of the original checkouts.

In a separate test, each installation imported a synthetic Conversation,
replayed it without duplicates and appended a live turn after history
permission ended.

For the signed-in historical Recall test, live Capture created two Git
Projects. We ran Koed Desktop’s inference and review code against two
imported Desktop Conversations. Each joined its matching Project through
the Git Anchor alone. The CLI queried one Project and the Desktop editor
queried the other. Both returned the correct code and the Memory Event ID
of the original imported user message. We checked the IDs in PostgreSQL.
Both source Conversations came from the Desktop editor.

In a separate test, we restored two offline Git remotes and created two
temporary Projects with matching Git Anchors. Two imported Desktop
Conversations already had Git Anchors and joined immediately. Eight others
stayed outside the Projects through several refreshes of the Project list.
After we reloaded the Koed window, Desktop assigned all eight automatically.
Each Project contained the five imports from its repository. None of the
seven imports from a repository without a remote joined either Project.
We removed both test Projects and remotes afterward.

The [offline tests](adding-an-ai-client.md#run-the-offline-project-recall-test)
use synthetic events, embeddings and answers. They cover blocking Recall
and non-blocking Recall from the other installation after Disconnect.
They match evidence to Memory Event IDs, reject repeated calls and cancel
a task that the test keeps pending. Separate tests cover Disconnect during
Repair and a CLI Conversation that starts during a Capture Pause.

The [journal tests](../apps/api/src/memory/grok-build-journal.test.ts)
use PostgreSQL to check recovery after a pause interrupts a saved turn.
They also interrupt the first CLI upload, Historical Import and the first
upload after a gap. The [connection tests](../packages/koed-server/src/grok-build-product.test.ts)
simulate a runtime upgrade and a damaged registration. The
[CLI tests](../packages/koed-server/src/grok-build-platform.test.ts)
check that a slow inspection leaves the supervisor free to handle other work.

On Plus, CLI 2.0.21 rejected `/effort high` for `grok-4.7`. Koed found only
Medium for Grok 4.7, 4.6 and 4.5. Composer 2.5 listed no effort options.
We tested multiple levels and account changes with a simulated CLI.
We did not test effort selection on a signed-in Premium account.

With `grok-4.7`, a synthetic summary test passed with native tools disabled. The session title worker also generated
a valid title for a made-up Conversation. In a separate test, the Koed driver
requested synthetic evidence and returned the expected fact and evidence
index. This test used a simulated search result. It did not query saved Memory.

Offline tests used a simulated Memory Model to generate and reopen Project
and Conversation summaries with citations. Separate PostgreSQL tests verified
that both Grok sources supplied local summary evidence and that another User
could not read it. The tests also covered partial setup, a change from
**New conversations only** to a date range, and Memory Answer usage reporting.

In offline tests, we simulated the CLI replacing its transcript while two
completed turns were waiting for Capture. The watcher recovered both in
order. Separate tests confirmed that it rejected a changed reply and a
replacement without a matching signal. For both
installations, simulated Capture Policies confirmed that an excluded
Conversation did not block the next eligible import.

Continue testing the remaining [installed client cases](adding-an-ai-client.md#test-the-installed-client).
Repeat Connect and Repair in the packaged app for both installations.
These include Capture Pause, denied Folders, Disconnect, rejected calls
and concurrent Conversations. Repeat signed-in Recall with the current
evidence tools, including collection and cancellation. Test CLI-authored
history, citation links in Koed Desktop and older Cursor releases separately.

See [native events](raw-ingestion-projection.md#grok-build-observations)
and [the Capture sequence](service-sequence-overview.md#grok-build-capture)
for the evidence that Koed requires before it saves a turn.
