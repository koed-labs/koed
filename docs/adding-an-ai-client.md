# Adding an AI Client

An AI Client is an external tool that runs Conversations.
A Conversation is one thread in that tool.
A turn starts with a request and ends with the response.
The client controls the Conversation. [ADR 0065](adr/0065-capture-and-recall-without-managed-conversation-execution.md)
explains why Koed leaves that work to the client.

Start with one turn. Capture saves eligible activity as Personal Memory.
Recall retrieves evidence from Memory. A Project groups related Conversations.
Your first test is to capture a fact and recall it from the correct Project.

A [Supported AI Client Integration](../CONTEXT.md) needs all three features.

- The Transcript Watcher reads complete records from the client transcript.
- The Supported Capture Hook signals changes and supplies evidence that a turn ended.
- The AI Client calls Koed memory tools for Recall.

The MCP Server provides access to Koed tools. An MCP connection alone covers
only Recall. The examples below link to the current code for each step.

## Reference implementation

[Grok Build PR #652](https://github.com/koed-labs/koed/pull/652) shows how
one connection can cover the CLI and Desktop while Koed tracks their
permissions and sources separately. Start with the
[offline Project Recall test](#run-the-offline-project-recall-test).
Follow one turn from the Capture Hook through the Transcript Watcher,
then check which Project can recall it.

Use the [Grok Build test results](grok-build-integration.md#evidence-and-open-tests)
as a template for reporting what you verified with the installed client,
what you simulated and what remains untested.

## 1. Find out what the client supports

A preview lets Users test a limited integration. Document where it appears
by default, which installations work and which tests remain open.
Before you claim support, run the [installed client tests](#test-the-installed-client)
for each platform and installation.

Use a separate test profile with made-up Conversations. Keep temporary files
under `scratch/`. Never commit real transcripts, credentials or private
configuration. These files can expose personal data.

A Folder identifies the directory where a Conversation ran. A Git Anchor
identifies the repository across copies. For each installation, record the
client version, operating system and profile type in the issue or pull request.

Check each installation separately on each platform. Use the same platform
check for discovery and Desktop status. For example, Koed can connect
[Grok Build CLI on Linux and WSL](grok-build-integration.md#linux-and-wsl)
while the editor integration requires an Apple silicon Mac. Test a CLI-only
setup with a Windows launcher earlier on the WSL search path. Check which
executable Koed runs and which profile it updates. Record native WSL results
separately from Linux CI and [simulated WSL tests](../packages/koed-server/src/grok-build-platform.test.ts).

| Question                                | What to record                                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| How does Koed find the client?          | Identify the executable, version and active profile. Describe who owns the configuration files and when the client reads changes.          |
| Which Conversation produced the record? | Trace the same Conversation ID through the hook, transcript and Recall request. Test two simultaneous Conversations in one Folder.         |
| Which records can Koed read?            | Locate the authoritative transcript. Describe how the client appends, rewrites, splits or replaces records across restarts.                |
| How does Koed know a turn ended?        | Match the request and its Folders to the final records. Compare the event order for normal replies, tool calls, interruptions and retries. |
| Where did the Conversation run?         | Record the original Folder and Git Anchor evidence. Test no Folder, multiple Folders and Folder changes during a turn.                     |
| How does the client request Recall?     | Describe how the client registers tools, requests approval, identifies each caller, returns results and cancels requests.                  |

Separate what you observed from what the client documentation promises.
Include the steps to repeat each test. List any questions that remain open.

File growth alone cannot prove that a turn ended. Compare the
[Pi transcript reader](raw-ingestion-projection.md#pi-session-adapter) with
[Antigravity CLI](raw-ingestion-projection.md#antigravity-cli-source-contract).
If a required feature or record range remains uncertain, document the gap before you claim support.

For each optional feature in section 6, record whether the integration supports it.
For each decision, describe how to test the expected behavior.

## 2. Identify the source and store its records

A connection records which client the User allows Koed to read. One
connection can cover several sources. For example, Antigravity shares one
Desktop connection across its command-line interface (CLI) and App.

| Installation    | Source type (`sourceKind`) | Client that produced the records (`sourceRuntime`) |
| --------------- | -------------------------- | -------------------------------------------------- |
| Antigravity CLI | `antigravity`              | `antigravity-cli`                                  |
| Antigravity App | `antigravity-app`          | `antigravity-app`                                  |

An adapter reads a specific client format. The journal stores signed source
records. Projection turns eligible records into Memory Events. Each Memory
Event represents one item from a Conversation.

1. Add the connection to [ai-client-connections.ts](../packages/shared/src/ai-client-connections.ts).
2. Define the source type, runtime, file format, format version and adapter version in the [source adapters](../packages/shared/src/ai-client-source-adapters.ts).
3. Preserve the original User, device, profile and Conversation ID.
4. Test two independent sources that use the same Conversation ID. Koed must keep them separate.
5. Trace one record through [API validation](../apps/api/src/memory/conversation-source-journal-schemas.ts), [journal storage](../packages/db/src/conversation-source-journal-repository.ts) and [Projection](../apps/worker/src/raw-projection-service.ts).
6. Look for client lists and default cases that assign unknown records to an existing client.

For example, run `git grep -n 'antigravity' -- packages apps` from the
repository root to find where Koed handles Antigravity.

Embeddings are vectors that Koed uses for search. LCM organizes Memory into
summaries. For each record type, decide what Koed stores, displays, converts
to Memory Events, embeds and summarizes. Make sure that hidden reasoning,
Approval Activity, system instructions and unknown records stay out of Memory.

A migration changes the database structure or data. The [Antigravity migration](../packages/db/drizzle/0005_antigravity_capture.sql)
shows the separate rules for Projection and display. If the database structure
changes, update [schema.ts](../packages/db/src/schema.ts). Add a migration with
a matching journal entry and snapshot. Keep existing migrations on the target branch intact.

## 3. Connect and disconnect the client

Use the same [CLI operations](../packages/koed-server/src/cli-integration-operations.ts)
and [permission functions](../packages/koed-server/src/ai-client-authorization.ts)
for Desktop and the CLI. The [Antigravity integration](../packages/koed-server/src/antigravity-integration.ts)
shows how Koed handles configuration conflicts. `KOED_HOME` identifies the
directory for the active Koed installation.

Live Capture reads new activity. Historical Import reads earlier Conversations.
The User can stop Historical Import and keep live Capture on.

| Operation  | Expected behavior                                                                                                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detect     | Koed reports the installation, version, active profile and configuration status. It reads no transcripts before the User connects.                                                        |
| Connect    | Before the User agrees, Koed explains which new and earlier Conversations it will read. Setup preserves custom entries and client approvals.                                              |
| Repair     | Koed identifies the owner of each entry. Before the User agrees, Koed explains which entries it will replace. If a custom entry conflicts, Koed preserves the connection and permissions. |
| Disconnect | Koed stops live Capture and Historical Import. The User keeps existing Memory. Disconnect stays available if a hook fails.                                                                |

1. Before you edit any file, inspect all affected files for conflicts.
2. Install the Koed entries.
3. Make sure that the entries point to the active `KOED_HOME`.
4. If setup fails, undo only your edits. Preserve changes that other processes made.
5. Use `connectAiClientAfterSetup` to grant access only after setup succeeds. If the User disconnects during setup, the client must stay disconnected.
6. On Disconnect, call `disconnectAiClientThenRemove`. This function revokes access before it removes entries that Koed owns.
7. If revocation fails, tell the User that Koed can still read Conversations.

Pass [server status](../packages/koed-server/src/status.ts) through the
[Desktop protocol](../apps/desktop/src/ipc/local-ai-client-protocol.ts).
Use the [shared connection status](../apps/desktop/src/renderer/v1/client-health.ts)
for [Home](../apps/desktop/src/renderer/v1/home/Home.tsx) and
[Settings](../apps/desktop/src/renderer/v1/settings-ai.tsx).
Compare [onboarding](../apps/desktop/src/renderer/v1/onboarding/ClientSetup.tsx)
and both screens with the JSON results from `setup`, `check`, `repair` and `remove`.

Check the shared icon on the onboarding card, Home square, AI Clients row
and Import status. For a product with two installations, try each one alone
and then both. For shared controls, check that one action covers both
installations and still works when only one is present. Document shared
settings and whose history Koed can read in the client’s integration guide.
Keep the onboarding screen focused on choosing AI Clients.

Test a configuration conflict in each installation in turn. With a shared
onboarding control, show which installation connected. Let the User continue
with it or retry only the failed installation. Preserve custom entries and
keep history on hold until the User confirms the range. Disconnect during
setup must still win.

Check the client icon in Project Conversations in both themes. Verify its
tooltip and accessible name. Use the shared client labels so a new client
does not need a separate name on every screen.

Test source builds and the packaged app separately. Start with the default
environment and check which clients appear in Desktop and CLI help.
If Connect or Repair needs the packaged runtime, use the
[private Desktop supervisor](../packages/koed-server/src/desktop-status-rpc.ts).
It can verify the runtime that Desktop owns. Test each installation separately.
Opening the controls must leave client files and permissions unchanged.

Connect both installations, upgrade the packaged runtime and remove the
old version. If a launch path changed, Check should flag the stale entry.
Run Repair and verify that the MCP Server and Capture Hook use the new
paths. Keep the original history cutoff, import choices and pending turns.
Repeat with a custom entry and a failed verification. Check that Koed
preserves the User’s edits and rolls back its own changes.

Make the native CLI respond slowly to a status check. While it runs, send
another request to the Desktop supervisor. Check that the supervisor can
handle the request and that a timed-out probe reports the client as
unavailable or in need of Repair.

Test Disconnect while Setup or Repair prepares the runtime. Repeat during
file changes and verification. Start each test through the same operation
that the CLI or Desktop calls. Make sure that Disconnect still wins when
the earlier operation finishes. Keep the other installation connected.

If one connection covers two installations, test both installation orders.
Install the second client while Koed runs. Then test removal of either installation.
Damage one registration and disconnect both. Verify that Koed revokes both
grants in a single write before removing any entries. Koed should report
any files it cannot safely clean up. Repeat with the other registration.

## 4. Capture one turn

The Local AI Runtime runs background tasks for one `KOED_HOME`.
MCP connections share that runtime. Connect the
[TypeScript Capture Hook](../packages/mcp-server/src/capture-hook.ts) to the client.
Register the watcher in the [Local AI Runtime](../packages/mcp-server/src/local-runtime-server.ts).

### Match the signal to the transcript

The consent revision tracks changes in permission.
Limit the signal to the source, applicable Folders, consent revision and
evidence that the turn ended. Never include transcript text in a signal.

If the watcher misses a signal, use evidence that survives a restart.
A later signal cannot authorize an earlier turn without that evidence.
See how the Antigravity [signal handler](../packages/mcp-server/src/antigravity-capture-signals.ts)
and [watcher](../packages/mcp-server/src/antigravity-transcript-watcher.ts) work together.

### Decide which records Koed can save

The Capture Policy determines which activity Koed can save.
A Capture Pause temporarily blocks automatic Capture. A client that reports
no Folders gives different evidence from a client that omits Folder information.

1. Locate the transcript by its Conversation ID in the expected profile directory.
2. Reject paths outside that directory, replaced files and conflicting evidence.
3. Read complete records in their original order, in batches of limited size.
4. Before each write, make sure that the connection still permits Capture.
5. Before each write, apply the Capture Policy and any Capture Pause to the Conversation and every applicable Folder.

### Capture tool activity with the turn

Follow the [Codex transcript adapter](../packages/mcp-server/src/codex-transcript-parser.ts).
The same connection consent, Capture Policy and Capture Pause cover messages
and tool activity. A separate tool Capture setting is unnecessary. Native
permission to **run** a tool stays with the AI Client. Keep tool arguments
and results out of hook signals and diagnostics.

For each installation, inspect the native transcript for a successful command,
a failed command followed by a successful reply, and a cancelled turn.
Record which fields are present and which are missing.

| Native evidence | What Koed should keep                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| A tool call     | Its name, arguments and native call ID when available. Use the source position to distinguish calls even when the same tool runs twice. |
| A tool result   | The reported output, exit code and status. Match it to the call within the same Conversation and turn. Leave missing values unknown.    |
| A turn ending   | Record the outcome separately. A failed command can be followed by a successful turn.                                                   |

Keep the eligible original data in the journal. Give each supported tool
record its own canonical item and collapsed tool renderer. Add explicit
Projection and presentation rules for each source adapter. Include compact
tool text in the agent turn for retrieval, embeddings and LCM. Use the
[shared display limits](../packages/mcp-server/src/transcript-tool.ts) of
800 characters for input and 1,200 for output. A shortened preview can
still contain secrets. Tell Users that commands, file contents and output
can become searchable. Keep internal reasoning, approval activity and
unidentified provider data out of Memory. Review Team sharing separately.

Test live Capture, replay and Historical Import with the same fixtures.
Check that each tool appears once in order, that only the preview enters
the searchable turn, and that the full value remains available in the
authorized tool view. Repeat with Capture paused and with a denied Folder.
Verify that a later successful turn cannot recover excluded tool data.

### Save the records

The live cursor marks the last position Koed processed successfully.
A journal generation groups signed records from one continuous range.
See the [Antigravity implementation](../packages/mcp-server/src/antigravity-transcript-capture.ts)
for an example.

1. Start live Capture at the first position that the User permits.
2. Send eligible records through the existing journal, raw ingestion and Projection steps.
3. After all steps succeed, advance the live cursor.
4. If Koed retries the same records, make sure that each Memory Event appears only once.
5. If Koed skips excluded records, start a new journal generation after the gap.
6. Keep the same Conversation and all previously signed bytes.
7. When Capture resumes, leave the records from the pause out of Memory.

Test a pause before the first turn and another pause after a saved turn.
After each pause, resume Capture in the same Conversation. Send two new
turns. Make sure that Koed saves each new turn once and skips the paused
turn. If the client replaces its transcript, repeat with file replacement.
An earlier signed range can help Koed recognize a replacement. The first
eligible turn has no such proof. Never read excluded bytes to establish it.

Interrupt Capture after Koed signs a turn and before Projection. Pause
Capture before the retry. Resume without sending a turn during the pause.
Check that the interrupted turn stays out of Memory and the next two
eligible turns appear once each.

Interrupt the first upload, Historical Import and the first upload after
a gap. Stop each operation after Koed creates the journal but before it
saves the first segment. Resume the Conversation and let the client replace
its transcript. Verify any signed prefix from an earlier generation.
When no signed bytes exist, admit only the observed request range. See
the [Grok Build recovery tests](../apps/api/src/memory/grok-build-journal.test.ts).

Stop the watcher and finish two turns in the same Conversation. Restart
the watcher and check that both turns appear once, in order. Repeat with
the second write still in progress. If the client replaces its file on
each write, test a genuine replacement, a changed reply and a replacement
with no matching signal. The [Grok Build tests](../packages/mcp-server/tests/grok-build-events.test.ts)
check that each turn keeps its original byte range. A later signal cannot
grant permission to read an earlier turn.

Compare the timeline, text and source with the original Conversation.
Make sure that Koed preserves the original Folder and Git Anchor.
The current checkout alone cannot prove the original location.
Follow the [Git Anchor rules](adr/0070-inferred-git-anchors-for-unresolved-history.md).

## 5. Test Recall from the correct Conversation

A Captured Session records a Conversation in Koed.
Expose `memory_answer` through the existing MCP Server or a client tool adapter.
Keep diagnostic tools hidden.

Identify each caller by the client runtime and its Conversation ID.
A trusted Captured Session ID also works. Neither the MCP connection ID
nor the working directory identifies the Conversation.

A blocking call waits for the answer. A non-blocking call returns a task ID.
Use the [Personal Project resolver](personal-project-recall.md) for both.
It finds the Projects that contain the current Conversation.
Test missing IDs, conflicting IDs and IDs from another User.
If Koed cannot identify the Project, never expand the search to all Memory.

If the client requests Recall during its first turn, see
[local-recall-client.ts](../packages/mcp-server/src/local-recall-client.ts).
Koed can register the Conversation before it saves any messages.
If Koed cannot establish the identity, return the applicable error or pending status.

The Memory Model produces answers from evidence. Use an existing Memory Model
to test [non-blocking Recall](async-memory-answer.md) through the new client.

1. Call `memory_answer` with `delivery_mode=non_blocking`.
2. Save the `task_id` from the response.
3. To wait for the answer, call `memory_answer_result` with that `task_id` and `wait=true`.
4. Match the source IDs to the original Memory Events.
5. Submit another request.
6. While that request is pending, cancel it with `memory_answer_cancel` and its own `task_id`.
7. Collect the cancelled task again. Make sure that it returns no answer.
   If it completed before cancellation, repeat the cancellation test.

Both modes use the same task API. Test [evidence delivery](durable-memory-answer.md#evidence-delivery)
in both modes. Use the original `task_id` with `memory_answer_evidence`.
If the answer includes `next_evidence_reads`, pass up to eight entries as
`selections` per call. Follow the returned offsets for longer sources.
Make sure that each source belongs to the expected Project. Reject a
second use of any single-use call identifier.

## 6. Test optional features

### Historical Import

If the client supports Historical Import, register it with the
[import coordinator](../packages/mcp-server/src/historical-ingestion-coordinator.ts).
Document the default behavior, how the User selects a range and how the User withdraws permission.
Track import progress separately from the live cursor.
Test the saved range on a new connection. During onboarding, defer import
until the User confirms the range. Try no history and restart Koed. Stop an
import, run Repair and check that the import stays off. Test both choices
after a restart. Changing **New conversations only** to a date range should
start eligible imports. **Stop import** should keep them off. Preserve older
opt-outs when the original choice is unknown. With two installations,
verify that each checkpoint belongs to the right selection. If Import status
shows a combined count, check it when one import finishes first, fails or
has yet to report a total.

Test an import that overlaps live Capture. Restart the import halfway through
a page of results. Test malformed records, a page of skipped entries and an
empty range. Koed must still import later eligible records.

If the client records local time, test positive, negative and fractional-hour
offsets, midnight rollover and a clock change within one Conversation.
Check the stored UTC times and the order of turns on a machine in another
time zone. For an unsupported timestamp, check the reason in **Import status**.

Give the newest Conversation a Capture Policy of `disabled` or `ask`.
Keep an older Conversation eligible. Check that Koed skips the restricted
Conversation without reading its transcript and continues to the older one.
Repeat after registration, before the first import batch. Test a temporary
Capture Pause separately. When the pause ends, the import should resume.
If the client requires every Project to allow Capture, test an unrelated
Project restriction too. The [Grok Build import tests](../packages/mcp-server/tests/grok-build-historical-import.test.ts)
show when the whole import must wait.

Withdraw permission during an import. Make sure that the import stops.
Live Capture must continue without another read of excluded history.

#### Check Project membership after import

An imported Conversation can appear in Recents and still be outside the
calling Conversation’s Projects. Check both membership and Recall.

1. Identify what the client recorded when the Conversation began. Preserve
   [original source context](source-time-attribution.md). A path alone cannot
   establish an exact Folder or Git Anchor.
2. If the client has reliable evidence of a local import, follow
   [ADR 0070](adr/0070-inferred-git-anchors-for-unresolved-history.md).
   Add its evidence to the [shared Git Anchor checks](../packages/db/src/personal-git-inference-evidence.ts).
   Show how Koed verifies the start time, recorded path and imported records.
   Check the same evidence when Desktop previews and applies the correction.
3. Use two disposable repositories with distinct remotes. Record a different
   fact in each before connecting the client. Establish a Project for each
   Git Anchor through live Capture. Import the earlier Conversations.
4. Leave Koed Desktop open until it finishes scanning Folders.
   Make sure that each eligible Conversation joins its Project through the Git Anchor.
   Do not add it manually, create a Folder rule or run the correction code yourself.
5. Compare membership in Desktop with the stored Project membership.
   Make sure that the original Git and Folder records stay unchanged.
   Record any window reload or restart that the test required.
6. In a fresh Conversation in each repository, ask the same question without
   giving away the answer. Match each citation’s `sourceId` to the imported
   user message’s Memory Event. Look for evidence from the other Project.
7. Record which installation wrote the history and which requested Recall.
   Repeat with history from each installation. A successful query from the CLI
   proves only that the CLI can request Recall.

Test a missing checkout, a newer checkout, conflicting evidence, a known
copy and a previous User correction. None should trigger automatic
assignment. If the client lacks reliable evidence, document when the User
needs **Add to Project**. See the [Grok Build example](grok-build-integration.md#check-project-membership).

### Memory Model

A connected client can request Recall even if a different client produces the answer.
For example, only the Antigravity CLI can run Memory Model tasks for Antigravity.
A driver connects Koed to a client. If the client performs these tasks, see the [list of Memory Model drivers](../packages/shared/src/ai-client-contract.ts)
and the [local runner](../packages/mcp-server/src/ai-client-runner.ts).

Show only models and reasoning levels that the client reports. Check the
options per account and model. Test a fixed level, a choice of several levels
and a missing list. If an account loses access to a saved level, verify that
the runner stops before sending evidence.
Test how the [shared Memory Model page](../apps/desktop/src/renderer/v1/MemoryModelSettings.tsx)
saves the selection from both AI models and Summaries.
If the model needs a private profile, exclude that profile from Capture and Historical Import.
If the User cancels sign-in or deselects the profile, keep the connection state unchanged.

Synthesis means producing text from evidence. Keep Synthesis in the AI Client.
Never silently substitute a different model, profile or backend language model.
For each task, test timeouts, cancellation and an unavailable model.

A Memory Answer can require more evidence. Apply the original permissions,
evidence limits and citation rules to each additional request.
See the [Antigravity runner](../packages/mcp-server/src/antigravity-memory-runner.ts)
and the [Grok Build runner](../packages/mcp-server/src/grok-build-memory-runner.ts).
Try a signed-in account with synthetic evidence. Verify the model ID, the
returned evidence index and cleanup after a failed request. When only one
installation supplies models, check that disconnecting it removes the choice
even if the other installation stays connected.

#### Test summaries and usage

1. Choose the new client as the Memory Model. Generate a Project summary and
   a Conversation summary from another client's evidence. Reopen both and
   check their model, source IDs and citations.
2. Use another Memory Model to summarize Conversations captured by each new
   installation. Verify that the database returns only eligible Personal
   Memory. Check that another User cannot read the same evidence.
3. Ask a question through MCP and Desktop. Follow the reported token counts
   from the [executor](../packages/mcp-server/src/memory-tool-executor.ts)
   through the [API schema](../apps/api/src/memory/raw-conversation-schemas.ts).
   Attribute each attempt to the client that ran the model. Include a retry,
   a cancellation and a response with no usage data. Keep unknown counts
   distinct from zero.

Use the [Memory Model driver list](../packages/shared/src/ai-client-contract.ts)
when validating a model assignment. Check the source names used by the
[summary schema](../packages/shared/src/floating-kin.ts) separately.
A local summary reader must not grant access to Team sharing or sync.

### Remote Capture, sync and sharing

Local Capture grants no additional access. If the integration omits a feature,
make sure that Koed denies access through that feature. For each feature
you support, test the limits below.

| Feature                                                   | Test                                                                                                              | Expected result                                                                                                |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [Remote Capture](headless-remote-mcp.md)                  | Request remote Capture with permission for Recall alone.                                                          | Koed requires separate permission for remote Capture.                                                          |
| [Personal Device Sync](personal-device-sync-protocol.md)  | Upgrade two test devices that share a signed record split across segments. Add an eligible turn.                  | The receiver accepts the original signed bytes unchanged and the new turn.                                     |
| [Team source access](team-conversation-source-sharing.md) | Pause Capture during a turn. Resume Capture. Import earlier history. Revoke the separate grant for source access. | The privacy rules still apply. The gap and import expose no unauthorized records. Revocation ends that access. |

A checkpoint preserves completed turns for another device.
Before publication, match the completed turn to the journal bytes that Koed processed. An incomplete turn cannot extend Team access.

## 7. Test the integration and report the results

### Automated tests

Install the [required tools](../README.md#requirements). From the repository root, run `pnpm install`. Then run `pnpm build`.
From the repository root, run the Antigravity tests below.
These tests use [notifications from the file system](../packages/shared/src/local-work-signal.ts).
If you see `antigravity_capture_wake_failed`, make sure that Node can watch the temporary signal directory.

```bash
pnpm --filter @koed-labs/server exec vitest run src/antigravity-integration.test.ts
pnpm --filter @koed-labs/mcp-server exec vitest run tests/antigravity-transcript-capture.test.ts tests/antigravity-recall-hook.test.ts
```

Add equivalent tests for the new AI Client. Use test data to reproduce
these failures. Include tests for each API, database, worker and Desktop
change.

| Test case                                                                  | Expected result                                                          |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Remove the connection while setup runs.                                    | The client stays disconnected when setup finishes.                       |
| Drop, repeat or reorder signals. Restart with work pending.                | The watcher processes the oldest eligible turn first, even across pages. |
| Split a record across writes. Send a valid turn after an oversized record. | Koed skips incomplete turns and continues with later eligible turns.     |
| Change the Folders or withdraw permission before the turn ends.            | The watcher and API reject unauthorized writes.                          |

Run `pnpm fmt:check` from the repository root. For `pnpm verify`, use a disposable
PostgreSQL database with pgvector. Set `DATABASE_URL` to that database.
Then run `pnpm verify`. See the [database test instructions](../CONTRIBUTING.md#database-backed-verification-on-wsl).

### Test the installed client

For each supported platform, sign in with the test profile from section 1.
An Anchor is a Folder or Git Anchor that groups Conversations.
Prepare Projects A and B with no shared Conversations or Anchors.
Use a different test fact for each turn.

| Action                                                                                                 | Expected result                                                                             |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Let Koed find the client before setup.                                                                 | Koed reads no transcripts.                                                                  |
| Connect the client. Run the CLI `check` command for this client. Repeat setup. Repair a missing entry. | Custom entries survive. If setup fails, Koed grants no new permission.                      |
| Record a fact in Project A. Restart the Local AI Runtime.                                              | The fact appears once in the correct Conversation.                                          |
| In another Conversation in A, ask for the fact without stating the answer.                             | Project Recall cites the original Conversation.                                             |
| Ask the same question in B.                                                                            | Project Recall returns no evidence from A.                                                  |
| Pause Capture. Send a fact. Resume Capture. Send another fact.                                         | Only the fact from after the pause appears.                                                 |
| If the client supports Folder restrictions, send a fact from a denied Folder.                          | Koed saves no record of that fact.                                                          |
| Disconnect the client. Send another turn. Restart the Local AI Runtime.                                | Capture and import stay off. Another authorized client can still recall the earlier Memory. |

Run the tests for the features you selected in section 6.
Record the platform, version, expected results and actual results.
Report tests with simulated data separately from tests with the installed client.
List any cases you did not test.

### Documentation and release checklist

Before you open the pull request, search for an existing client with similar
features. For example, run `git grep -in 'Claude Code'` from the repository
root. Check which lists describe all supported clients and which describe
only clients that offer a particular feature.

- [ ] Update the [README](../README.md) introduction, **Supported AI Clients** badge and [feature descriptions](../README.md#features). Add the setup command or Desktop steps and a guide link to [Connect an AI Client](../README.md#connect-an-ai-client).
- [ ] Write a client guide and link it from [Running Koed](running-koed.md). Cover installation, permissions, troubleshooting, Repair and Disconnect. For each installation, list supported platforms, tested versions and any known minimum version.
- [ ] Document [tool Capture](#capture-tool-activity-with-the-turn) for each installation, including missing fields, size limits and any differences between live Capture and Historical Import.
- [ ] Check [configuration](configuration.md), [Desktop settings](desktop-settings.md) and [Memory Model settings](local-memory-agent-settings.md). Document profile locations, shared settings, history defaults and available model options where they apply.
- [ ] Update the [source contract](raw-ingestion-projection.md), [service sequence](service-sequence-overview.md), [Project Recall guide](personal-project-recall.md) and any affected protocols. Explain how Capture, Historical Import and Recall work and where their limits differ by installation.
- [ ] Review [Current Product Boundaries](../AGENTS.md#current-product-boundaries). Check that the supported clients, platforms and preview limits agree with the user guides.
- [ ] Follow the [changeset instructions](../.changeset/README.md) and [release policy](release-versioning.md). A new AI Client normally warrants a minor changeset for `@koed-labs/koed`. Write the release note in terms of what Users can do and where it works.
- [ ] Use the [pull request template](../.github/pull_request_template.md). Describe the supported features, any database migration and its effects. Include reproducible test steps and separate installed client results from simulations and untested cases.

### Run the offline Project Recall test

Build the workspace first. Point `KOED_PROJECT_RECALL_TEST_DATABASE_URL`
at a disposable PostgreSQL database with pgvector. The test runs migrations
and creates synthetic Users and Conversations.

```sh
pnpm --filter @koed-labs/mcp-server test tests/project-recall-e2e.test.ts
```

The Grok Build cases run the built Capture Hook in a separate process.
They use synthetic native events and a loopback API. Each installation
captures a different fact in two Projects. A new Conversation in each
Project must retrieve its own fact. Two cases disconnect the original
installation and ask the other one to recall that fact. The test checks
the source IDs and rejects a second use of the same tool call.
The test collects non-blocking answers across installations and reads
evidence for both delivery modes. It uses a simulated pending task to test
cancellation. For both import formats it also checks Git Anchor evidence,
rejects a changed path and verifies Project membership after the correction.

The test runs the correction directly. It does not exercise the automatic
scan in Koed Desktop. Embeddings and Synthesis use deterministic test data.
Repeat the test with the installed client before claiming support.
