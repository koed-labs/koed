# Test the Grok Build developer preview

The signed-in CLI and Desktop each recalled the correct fact from two
separate Projects. Both cited the original Conversation in each Project.
Grok Build remains a developer preview.
See the [test results](#evidence-and-open-tests) and the [AI Client guide](adding-an-ai-client.md).

Use a separate macOS account with disposable Folders. Grok Build Desktop
and Cursor share `~/.cursor`. A User registration can affect both applications.
Use only test data in that account. When you allow Desktop Historical Import,
Koed treats compatible Cursor Conversations as Grok Build Desktop history.

## What the preview does

For live Capture, use the unified CLI or the chat panel inside the
Grok Build editor. Open one local Folder and start a new Conversation.
On macOS, press Shift+Command+L in the editor to start a new Agent.

The separate Agents Window did not write a local transcript in our test,
even with **This Mac** selected. Its hooks ran, but Koed could not save
the turn. Reconnecting the same installation cannot supply a missing
transcript. Historical Import does not recover these turns.

Capture saves eligible turns as Personal Memory. A turn includes a request
and its final response. The Capture Hook signals the Transcript Watcher.
The watcher reads only the range for that turn. Koed skips incomplete turns
and requests with more than one Folder.

Recall retrieves evidence from Memory. The MCP Server gives Grok Build
access to `memory_answer` for the Personal Projects of the calling Conversation.
Koed also provides tools to collect or cancel a pending answer and read
the sources for a completed answer.
[Call binding](personal-project-recall.md#grok-build-binding-experiment)
ties each request to the correct Conversation.

Each installation needs separate permission. Koed keeps the CLI and Desktop
sources distinct in Projects and Conversation timelines.

| Installation | Files that Koed updates                                   | Transcript directory              |
| ------------ | --------------------------------------------------------- | --------------------------------- |
| Unified CLI  | `$GROK_HOME/config.toml` and `$GROK_HOME/hooks/koed.json` | `$GROK_HOME/agent-host/projects/` |
| Desktop      | `~/.cursor/mcp.json` and `~/.cursor/hooks.json`           | `~/.cursor/projects/`             |

The CLI uses `~/.grok` by default. For a custom profile, set `GROK_HOME`
to the same absolute directory for Koed and Grok Build.

Keep your existing Memory Model. Grok Build runs its own Conversations.
This preview offers no Managed Conversations, remote Capture, Team source
access or Personal Device Sync for these sources. Connect leaves Historical Import
off. Each installation needs separate permission to import earlier Conversations.

## Set up the test account

1. On Apple silicon, install Grok Build CLI or Grok Build Desktop.
2. Open each installation that you want to test.
3. Sign in to Grok Build.
4. In the test account, follow the [source Quickstart](../README.md#quickstart).
5. Select an existing Memory Model in Koed.
6. From the repository root, start Koed Desktop with the preview flag.

```sh
export KOED_GROK_PREVIEW=1
pnpm desktop:start
```

In the source build, select Grok Build · Preview on Home or in Settings → AI models.
Choose Connect for one installation. Review the permission request.
Repeat for the other installation if you want to test both.
The packaged app does not offer this preview.

For the same operations from a terminal, use the same test account and
`KOED_HOME`. The following command grants both permissions. For one
installation, omit the other flag.

```sh
export KOED_GROK_PREVIEW=1
pnpm koed setup grok-build --cli --desktop --json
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

## Test Historical Import

Before connecting, save a complete Conversation in a single local Folder.
Use the CLI or the editor chat. Give the Conversation a unique test fact.
Keep it closed until the import finishes. If you already connected, choose
an older Conversation that you have not resumed since Connect.

1. Open **Grok Build · Preview** and choose **Import history** beside the
   connected installation. Check the date and your history range.
2. Confirm the import. Desktop includes compatible Cursor Conversations.
3. Choose **Check again** to see how many Conversations finished or were
   skipped. A Conversation can take time to finish indexing.
4. Choose **Stop import** to withdraw permission. Koed keeps saved Memory
   and continues live Capture.
5. Resume an imported Conversation and send a new request. Check that the
   earlier messages and the new turn appear together once.

From the CLI, choose one connected installation at a time. For Desktop,
replace `--cli` with `--desktop`.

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
you resumed later. Each file needs one recorded local Folder, complete
turns with UTC timestamps and a supported transcript format. The preview
accepts up to 4 MiB and 500 turns per Conversation. Desktop needs a matching
local workspace header. A Conversation visible only in the Agents Window
cannot supply the missing transcript. See [how Koed checks the files](raw-ingestion-projection.md#grok-build-historical-import).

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

## Repair and Disconnect

If a hook disappears, select Repair for that installation. If another
entry uses the name `koed`, inspect the conflicting entry before you retry.
Koed leaves conflicting entries in place. Repair cannot grant access
to another installation.

```sh
pnpm koed repair grok-build --cli --json
pnpm koed remove grok-build --cli --json
pnpm koed remove grok-build --desktop --json
```

Disconnect revokes access before Koed removes matching entries. If removal
fails, inspect the reported installation for remaining entries. Restart
Grok Build after removal. Make sure that a new turn creates no Memory.
Another authorized client can still recall earlier Memory.

Remove each connection before you turn off the preview. Removing
`KOED_GROK_PREVIEW` hides the controls but leaves existing grants in place.

## Evidence and open tests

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

Before adding Grok Build to the supported list, test the remaining
[installed client cases](adding-an-ai-client.md#test-the-installed-client).
These include Capture Pause, denied Folders, Disconnect, rejected calls
and concurrent Conversations. Repeat signed-in Recall with the current
evidence tools, including collection and cancellation. Test CLI-authored
history, citation links in Koed Desktop and older Cursor releases separately.

See [native events](raw-ingestion-projection.md#grok-build-observations)
and [the Capture sequence](service-sequence-overview.md#experimental-grok-build-capture)
for the evidence that Koed requires before it saves a turn.
