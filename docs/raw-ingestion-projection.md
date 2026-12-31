# Raw Ingestion and Projection

Koed stores coding-tool output in two layers:

- Raw ingestion records preserve source events as closely as possible to the
  originating tool.
- Projected records are Koed-specific semantic units used by retrieval,
  summaries, graph views, Questions, and memory APIs.

In domain terms, **Projection** is the transformation from captured source
activity into Koed semantic memory structures. This document describes the
implementation boundary for that transformation.

## Terms

- Connector: an integration boundary for a coding tool family, such as Codex.
  Future connectors can be added for other tools without changing Koed's
  semantic memory model.
- Source adapter: connector-specific code that maps provider output to a stable
  logical identity and an immutable source observation.
- Canonical conversation item: one `conversation_items` row for one logical
  provider item. Downstream code consumes this row and never branches on the
  source transport.
- Source observation: one `conversation_item_observations` row containing the
  exact app-server lifecycle event, transcript record, or control record that
  established or augmented a canonical item. Observations retain independent
  adapter, transport, payload, hash, source time, observation time, sequence,
  lifecycle kind, and ingestion status.
- Ingestion service: Koed API and repository code that accepts canonical raw
  records, validates ownership, and persists them idempotently.
- Projection pipeline: the implementation path exposed through
  `/v1/memory/conversation-items/project` that derives `sessions`, `turns`,
  `messages`, `tool_events`, `memory_events`, token usage rows, LCM nodes, and
  embeddings from raw source records.

Attached observations are not downstream semantic units. Projection reads them
only when all chunks are required to reconstruct one oversized canonical item;
the reconstructed item still has one canonical identity and one downstream
source link.

Source adapters submit canonical candidates and immutable observations. The
normal live-ingestion route owns `projection_status` and ignores client attempts
to set canonical priority or Projection state. The local historical-import
route instead accepts the complete output of the same trusted transcript
builder, including canonical identity, observation-only records, and explicit
`raw_only` classification, then enforces Personal Memory ownership and policy
inside the repository transaction. Historical pages share the owner's Capture
Policy and import locks while policy updates and import transitions remain
exclusive. Each page locks its source before reading the cursor and reserves
canonical and observation identities in a consistent order. Independent sources
can write concurrently; each rechecks and locks its run before recomputing
counters in a fresh statement. For a page of distinct new historical
records from one session, Koed can insert canonical rows together and then
insert their observations in the same transaction. It maps parents by
canonical identity, not database return order. If any observation is already
known, Koed checks the page item by item before attempting a batch insert.
This permits exact replay after Personal Device Sync closes a source Session
while still rejecting new items. A collision during a batch insert rolls back
the page attempt before individual replay and integrity checks. Observation-only
records can share that page or form a page on their own. They retain null
parents and do not create canonical items. Chunked and managed records retain
individual handling. The Codex page builder counts the UTF-8 bytes of each
new item and JSON array delimiters without serialising previous items again.

Historical LCM leaf packing can reuse an exact token count computed during
Projection in the same Worker. The last 2,048 entries contain only a digest
of owner, encoding and text plus the count. Policy-filtered text, a different
encoding, eviction or a restart can cause a miss; normal tokenization then
applies. This does not trust counts from imported metadata.

The local runtime can send serial Historical Import requests to its loopback
API without a fixed delay. Source journal requests keep a 100 ms minimum
start interval and a separate queue so a journal cooldown does not delay
unrelated background work. Remote and delegated clients keep the default
100 ms minimum start interval. Cancellation and server rate limits still apply.

The local Codex importer requests a resume lookup by artifact ID. While
input remains, it reads the owner-scoped cursor and parser state without
computing an embedding queue estimate. At the registered boundary it reads
live progress and waits if downstream work is incomplete. Only the server
can accept completion, after checking the source again. Ordinary status
lookups continue to include full progress.

For a newly discovered Codex source the local importer can use its
registration receipt to request one metadata pass. The API rechecks
admission and Capture Policy and applies the same conditional transitions
through eligible, queued and importing. Each transition stays durable.
The scheduler gets control before the first data request.

The local Codex importer can request the next bounded page in a single
batch call. Its last receipt supplies only a cursor hint. The API checks
the source, frozen frontier and offset, evaluates Capture Policy and
admission, and finds the segment on each request. A stale hint falls back
to lookup; a restart needs no continuation state. Reaching the frontier
ends raw intake only, not downstream completion.

For Codex segments the local API can build a bounded page directly from
the verified journal. The client supplies the saved offset, segment digest,
thread context and page limits, not another copy of transcript content.
The segment end is an upper bound: the transaction commits only through
the last record the shared parser resolved. A new pass reads that cursor
and rechecks admission. The API yields between parsing steps to keep other
requests moving. When the parser needs cross-segment lookahead or a larger
record prefix than the API can process in one step, the importer uses the
usual journal reader from the saved cursor.
Canonical identity is based on
provider thread, turn, item, and component identifiers; content hashes validate
observations but never establish identity. Koed writes the canonical row and its
observation in one transaction under an advisory identity lock. A replay of the
same observation is idempotent, while reuse of an observation identity with
different bytes fails visibly. Koed marks canonical rows as `projected` after the
projection pipeline has handled that raw record, including cases where the
correct projection is to preserve only the raw audit row and skip telemetry or
lifecycle noise. Pending and errored raw rows can be run through the Projection
endpoint again for deterministic catch-up. Managed-thread rows remain `held`
until exact transcript terminal evidence is persisted. The managed runner
normally releases them after reconciliation. Before selecting its ordinary
backlog, the worker may promote only held turns whose matching transcript
`task_complete` or `turn_aborted` observation is already durable. This closes
the crash and concurrent-reader recovery path without weakening the terminal
evidence boundary.

Projected Memory Event revisions include their canonical source identities as
well as the content hashes. Two Conversations with identical text must keep
separate Memory Events and source links. Replaying a Conversation still uses
its existing projection idempotency key.

Each Projection pass computes the complete session and canonical-item advisory
lock set for its selected batch, sorts and deduplicates each group, acquires all
session locks before any canonical-item lock, and acquires every lock before
writing derived rows. Live ingestion uses the same hierarchy before locking a
session row or canonical item: capture policy, session Projection, session row,
then canonical item. Projection never acquires another item lock after writes
begin. Concurrent capture, API Projection, and Worker Projection can therefore
overlap without holding a database row while waiting on a lock owned by the
other path.

Projection uses the DB-backed `projection_policy_rules` table as the explicit
positive allowlist for semantic transcript item types. The seeded defaults let
user, agent, subagent, tool call/result, and safe reasoning-summary items create
Memory Events and enter embedding and LCM work; system, developer, context,
lifecycle, token-usage, error, raw reasoning, and unknown items remain source
provenance only. The server refines generic provider `message` records from
their raw role before policy lookup, so developer/system records cannot inherit
the generic message rule. A role-user response item without stable provider
identity stays a raw-only source record; external JSONL uses the explicit
`event_msg:user_message` as the projectable prompt. The same semantic policy
row controls whether a Memory Event may enter embedding and LCM work.
Unlisted transcript item types default to raw provenance only until a policy row
deliberately opts them in. After a semantic-policy change, the authenticated
session Projection rebuild invalidates Memory Events and their embedding and LCM
derivations, then reprojects retained canonical items. It does not invalidate
the Conversation presentation read model.

Source custody is comprehensive rather than policy-selected: every complete
record is retained byte-for-byte and in source order in the Conversation Source
Journal. `projection_policy_rules` never decides whether a source record is
captured.

Owned Conversation rendering uses the separate DB-backed
`conversation_presentation_policy_rules` allowlist. It classifies canonical
source and managed-runtime items as `expanded`, `collapsed`, `status`, or
`hidden` and selects a bounded renderer kind. Presentation changes do not alter
Memory Events, embeddings, or LCM. Memory Projection policy contains no display
or renderer controls and must not be used to decide what appears in an owned
live Conversation. The separate authenticated presentation rebuild invalidates
only `messages` and `tool_events`, then reapplies presentation policy to retained
canonical items without changing source Projection state. See ADR 0042.

Provider adapters map native transcript records into canonical source item
types while retaining their adapter identity. Canonical `function_call` and
`function_call_output` items, rather than
lower-level MCP or patch lifecycle telemetry, are eligible for semantic policy.
Turn creation and Projection resolve the recorded AI Client through the same
mapping. App and CLI records keep their distinct Antigravity source runtimes.

## Transcript outcomes and usage

A turn boundary tells Projection when to seal pending output. It can also
close a failed or cancelled turn. For newly captured items, `metadata.turnOutcome`
records `completed`, `failed`, `cancelled` or `unknown` when the adapter
recognizes a terminal record. An absent outcome supplies no evidence of success.
The original Codex `task_complete` and `turn_aborted` events remain intact.
An abort without a recognized reason has an unknown outcome.

- Claude Code uses Stop and StopFailure for live boundaries. SessionEnd alone
  gives an unknown outcome. Each Stop or StopFailure has its own pending
  signal. The watcher uses the transcript size at the signal or, if unavailable,
  its timestamp to locate the next human request. It includes delayed replies
  up to that request and keeps the outcome on the preceding turn.
  It matches API error flags, exit codes and
  interruption flags to SDK messages by UUID. During Historical Import the
  final block of a main assistant record can seal a turn when a terminal
  stop reason or API error is present. Tool use and subagent records do not
  seal the parent turn.
- Pi recognizes `stop`, `length`, `error` and `aborted`. Reaching a length
  limit leaves the outcome unknown. If the response ends without a visible
  block, a contentless control carries the boundary. Pi links each entry
  to its parent. Projection groups the linked entries through the terminal
  record so the ending cannot be processed ahead of tool activity with
  the same timestamp. Reasoning remains outside semantic Memory.
- For Antigravity App and CLI, a verified Stop range supplies the boundary.
  Its last step supplies the outcome. ERROR means failure, CANCELED and
  CANCELLED mean cancellation, and a DONE model planner response without pending calls means
  completion. A request or tool step marked DONE alone leaves the outcome
  unknown. Historical records without a verified Stop do not create one.

Claude Code and Pi use explicit error flags, exit codes and interruptions to
populate tool status. A failed command can occur in a successful turn.
Missing tool status stays unset. Projection records provider usage in
`workflow_token_usage` once per Captured Session, source component and
response identity, falling back to native entry identity. Only one block
per response record carries counters. Pending Pi messages and Claude
snapshots with a null stop reason cannot claim the final usage. Input counts
include reported cache reads and writes. Pi needs both cache counters to
derive input or a total. A separately reported total remains valid even
when the input breakdown is incomplete. Reasoning already contributes to
output. Missing or invalid counts stay unknown. Managed Conversations retain
their separate usage accounting.

Existing journal bytes, canonical IDs and completed-turn controls remain
valid. This change does not backfill previously projected items.

### Personal tool activity

Antigravity App and CLI and Grok Build Desktop and CLI follow the
[Codex tool Capture policy](adding-an-ai-client.md#capture-tool-activity-with-the-turn)
for eligible live and imported records. Tool calls and results have separate
canonical identities. A turn-scoped digest of the native call ID links
them in one collapsed tool view. Calls without IDs stay independent.
The agent turn includes compact previews of up to 800 characters of input
and 1,200 of output. Full arguments and results remain available in the
authorized tool view. Shortening the text does not redact secrets.
No extra permission to execute a tool or share its data follows from Capture.

Live Capture checks JSON depth and entry counts as well as bytes before
sending a raw item. Structured payloads that exceed a limit travel in
reconstructable chunks. Each chunk keeps the numeric block index so
Projection can order parallel calls before reconstructing their content.

## Grok Build observations

These are native tests on Apple silicon with macOS 26.6.2. They used a local
test tool and disposable Folders. They do not establish Koed support.

| Observation                    | Unified CLI 2.0.21                                         | Desktop 3.34.23                                                                              |
| ------------------------------ | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Registration tested            | User hooks and MCP in an isolated `GROK_HOME`              | User and Project hooks and MCP in `.cursor`                                                  |
| Transcript root                | `$GROK_HOME/agent-host/projects`                           | `~/.cursor/projects`                                                                         |
| Request                        | `UserPromptSubmit` with `sessionId` and `promptId`         | `beforeSubmitPrompt` with `conversation_id` and `generation_id`                              |
| Completed turn                 | Matching `Stop` with `reason=end_turn`. Ignore `shutdown`. | Matching `stop` with `status=completed` and a successful `turn_ended` record                 |
| Two servers with the same tool | `PreToolUse` qualified the tool with the server name.      | Only `beforeMCPExecution` named the server. The earlier `preToolUse` could change arguments. |

Desktop 3.34.23 sends `transcript_path: null` on the first prompt. Koed
treats this like an omitted path. It rejects the request if the expected
transcript already contains data. The matching `stop` must supply the
verified path.

In Grok Build 3.35.4, the editor chat and the separate Agents Window
produced different results for the same local Folder. The editor wrote
a transcript. The Agents Window reported `cursor_version: "headless"`
and `transcript_path: null` at both submission and completion. The
[hook reference](https://docs.grok.com/build/agents-window/hooks) permits
a null path. Koed closes the request without Capture when `stop` lacks a
verified transcript. It never uses the hook prompt as a substitute.

With default compatibility settings the CLI also ran the User's Claude
hooks. The TypeScript Capture Hook ignores recognizable Grok events on the
Claude and Codex paths before it records a Folder, signals a watcher or
changes a Recall request. Leave the User's Claude configuration in place.

Koed can match a captured Session by User and external ID alone. The
Grok Build adapter qualifies the native Conversation UUID with the source
kind and a digest of the device instance ID and canonical profile path.
Capture and Recall use the same key. Repair changes neither the key nor the
native UUID. The key contains no local path.

In a CLI test with `--add-dir`, both `cwd` and `workspaceRoot` pointed to
the primary Folder. The transcript path was the same as for a single Folder.
Only `$GROK_HOME/agent-host/sessions/<id>/meta.json` listed both Folders.
The [event decoder](../packages/mcp-server/src/grok-build-events.ts) checks
the session ID and `workspacePaths` on submission and completion. It accepts
only one matching Folder. Desktop supplies `workspace_roots` directly.
A change to the Folder, profile, installation, consent revision or turn ID
invalidates the pair. Interrupting a CLI request produced only shutdown
events, which cannot complete a turn.

The [Capture Hook](../packages/mcp-server/src/capture-hook.ts) routes the
two explicit Grok Build sources before it checks for other clients. It
records Folder and Git evidence at submission. A private file under
`KOED_HOME/state/grok-build` holds at most 128 pending turns per installation.
It contains identifiers, paths, timestamps, offsets and hashes. Prompt text,
replies, credentials and tool arguments stay out of the file. An unfinished
request expires after one day. A completed pair expires after seven days.
A new grant cannot recover events from an earlier grant.

With the same MCP server name in three configurations, the CLI chose its
own entry first, then Claude's, then Cursor's. Reversing installation order
gave the same result. The [registration checks](../packages/koed-server/src/grok-build-registration.ts)
compare `grok inspect --json` with `grok mcp list --json`. The first command
reports the source file. The second reports the arguments, environment and
enabled state. An inherited entry cannot verify a CLI installation.

In a disposable profile, `grok mcp add` removed a comment from the TOML file.
The registration code prepares a separate block for Koed. Removal requires
an exact match. Desktop uses the User's `.cursor/hooks.json` and
`.cursor/mcp.json`. The [internal setup operation](../packages/koed-server/src/grok-build-integration.ts)
checks all selected files before writing any of them. It inspects the effective CLI registration and the Desktop files.
Grok Build Desktop can still require approval. If verification fails, it
restores files that still match its edits and leaves concurrent edits alone.
The [Grok Build integration](grok-build-integration.md) uses this operation for the CLI and Desktop editor.
For Connect and Repair, the packaged app sends the selected installation
to the [private Desktop supervisor](../packages/koed-server/src/desktop-status-rpc.ts).
The supervisor verifies the Desktop runtime before Koed registers its commands.

Grok Build Desktop 3.35.4 omitted empty Git configuration values from
the hook environment. Git then rejected even a local checkout lookup.
The Desktop Capture Hook restores the empty reset before a replacement
credential helper for the same scope. This affects only the hook process.
It leaves existing values and Git configuration files unchanged.

The [connection record](../packages/shared/src/ai-client-connections.ts)
stores separate CLI and Desktop grants under `grok-build`. Koed saves only its
own registration for each profile and checks the hook and MCP entries
against that record and the current grant before handling an event. A grant matches
the selected profile, command, arguments, environment and hook. Both grants
can change in a single write after verification. During onboarding, Koed
verifies them independently so a conflict in one profile leaves the other
available. Disconnect advances the
product revision before removal. Setup and Repair remember the revision
before preparing the runtime. They check it before editing files and again
when granting access. The other installation keeps its original live boundary. Remote Capture
remains unavailable.

The first request can lack a transcript path. The CLI sometimes creates
an empty file first and replaces it on write. Require zero bytes when
the path is absent. A resumed CLI turn replaced the file again.
The request pointed to the previous end of the file. When the file identity
changes, verify any signed prefix before reading the new turn. If Capture
was paused from the start, there may be no signed prefix. The local API
can authorize a first live range at the exact request offset. The watcher
checks the file from Stop and matches both the prompt and final reply
without reading earlier bytes. A later completion cannot authorize an
unobserved range.

When several CLI turns finish before the watcher reads them, each new
request must start at the previous Stop’s exact file identity and offset.
The watcher follows these linked signals to the latest Stop. Linux can
reuse a file identity after a replacement, so matching an earlier Stop
alone cannot verify the current file. The watcher checks the latest file
identity and size while reading only the authorized range for each turn.
It checks each turn’s own Capture Policy, byte range, prompt and final reply
before upload. If a replacement is in progress, the watcher waits for its
Stop. It rejects an unverified replacement and reports a Capture warning.
An interrupted upload can also verify its previously recorded range digest.

An interruption can leave a new journal generation empty. For a CLI
replacement, Koed follows the signed closures back to the last retained
range or a signed history snapshot. An empty history component supplies
no proof. If Koed has no signed prefix, it uses the authorized request
offset and leaves earlier bytes unread.

If a Capture Pause excludes a retry after append, Koed matches the turn’s
offsets and digest to the last signed segment. It advances the live
consumer cursor without reading or projecting the excluded content.
The next eligible turn can start at that exact offset. A gap in the
transcript still starts a new generation.

Desktop shares its storage with Cursor. The pathname alone
cannot establish who wrote older records or which Folder they belong to.

In two concurrent Desktop Conversations, both hooks shared a tool call ID.
The MCP progress token differed from that ID and repeated across servers.
Desktop ignored an argument change from `beforeMCPExecution`. Never put a
Conversation ID in a call based only on a tool name. A skipped call still
reached the execution hook, so that hook alone cannot prove approval.

Desktop loaded a temporary User registration without a restart and kept it
after a window reload. A random value added to a test tool at `preToolUse`
reached both `beforeMCPExecution` and the local MCP server after approval.
The `command` field contained the server name, so it cannot verify which
executable ran. A second test required a placeholder in the intended tool's
schema. Two concurrent calls reached different servers. Only the one with
the placeholder changed. See [Personal Project Recall](personal-project-recall.md#grok-build-call-binding).

The [Grok Build reader](../packages/mcp-server/src/grok-build-transcript.ts)
keeps `grok-build-cli` and `grok-build-desktop` separate. It accepts one
complete turn of up to 4 MiB and 4,096 records. It checks file identity,
the request digest and, for CLI, the final reply digest. The journal keeps the verified bytes.
The [adapter](../packages/mcp-server/src/grok-build-items.ts) projects the
User request, assistant `tool_use` blocks and the final reply. It accepts a
User envelope of `tool_result` blocks only when each result refers to a
different unanswered call in that turn. Intermediate prose stays outside
Memory. An unsupported tool name or malformed optional call ID omits that
call from Projection. Repeated IDs omit the ambiguous calls. A result must
still point to a unique, unanswered call.
A malformed record, another prompt or missing completion evidence
invalidates the range. The native turn and role identify messages. The
line and block identify tools. Only the final reply seals the turn.

The 1,000-item limit applies to one live turn or a whole historical
snapshot. Koed reserves space for all message pairs first. If a turn's
tools do not fit together, they stay in the journal and the final reply's
metadata records their count in `omittedToolItems`.
The private installation signal file holds aggregate counts of failed,
cancelled and incomplete requests. Closing a matching pending request
increments its counter once. The counters contain no prompt, reply, path,
tool payload, error text or Conversation identifier.

The database writes the items of a verified live Grok Build turn in one
transaction under the Capture Policy and Captured Session locks. A failed
write rolls back the whole turn. Projection and cursor advancement follow
the commit. The verified journal range remains available for replay.

The database accepts only local artifacts for these sources.
Messages appear expanded and tools appear collapsed. Both contribute to
Memory Events, embeddings and LCM. Replaying the same
turn creates no extra Memory Events. The local artifact cannot enter
Personal Device Sync or execution transfer. The shared adapter registry
still excludes Grok Build from Team publication. The [local watcher](service-sequence-overview.md#grok-build-capture)
handles verified live turns.

#### Grok Build Historical Import

New connections use the saved history range by default. During onboarding,
Koed defers import until the User confirms a range for the running service.
Choosing **New conversations only** records the preference without granting
history access. When the runtime starts with a history range, it grants
access only for installations waiting for that range. Each installation has
a separate history ID. **Stop import** clears the ID or waiting preference
and hides progress from that selection. Repair preserves a previous opt-out.
Older connections without an ID or recorded preference stay off until the
User chooses **Import history**.

An active history ID lets the [history provider](../packages/mcp-server/src/grok-build-historical-import.ts)
select complete local Conversations last active before Connect. CLI metadata must
identify one local Folder and a native host session. On macOS, the Desktop
reader matches each Conversation ID to the local Folder in Cursor’s
`composerHeaders` table. It reads the header fields from the SQLite database
in read-only mode. Compatible Cursor history counts as Grok Build Desktop.
Koed never reconstructs a Folder from a directory name.

The coordinator records the file identity, size and change time in a digest.
The local API verifies the grant, Capture Policy, recorded Folder and file
again before saving the transcript. Each transcript must fit in one 4 MiB
segment with at most 500 turn ranges. The parser requires the same
message structure as live Capture. It converts each recorded time to UTC
using the turn’s own offset, including fractional hours. It checks the
order and session bounds at the transcript’s one-minute precision.
Malformed records still invalidate the whole snapshot. At the first
well-formed but incomplete request, Koed retains only the contiguous
prefix of complete turns. It verifies the format and timestamp bounds of
the entire snapshot, including the excluded suffix. The coordinator records
`grok_history_incomplete_turn` and reports partial completion, or skips
the Conversation if the prefix is empty.
A missing, unsupported or inconsistent timestamp gives the skip reason
`grok_history_invalid_timestamp`. Koed leaves historical Git
identity unresolved when the native record supplies only a Folder.

An explicit `disabled` or `ask` rule for one Conversation skips that
selection. If Koed already registered the source, it records the skip
before moving on. A Capture Pause, non-personal visibility or a restriction
from the check across all Projects keeps the import waiting. The effective
Capture State alone cannot distinguish these cases.

The primary component starts at the end of the snapshot. The local
`history` component stores only the signed prefix under the same source
generation. Its end can precede the live start. A CLI replacement must still
match the retained prefix digest. No later Stop authorizes the excluded gap.
Only a full journal range can advance the historical cursor. Stable message
IDs use the turn’s starting byte and role. A later live append uses the
same Conversation and an independent cursor. Withdrawal stops import and
preserves the original live boundary and saved Memory.

For [Git Anchor inference](adr/0070-inferred-git-anchors-for-unresolved-history.md),
Koed checks the local `history` component for both installations. The
adapter version, external Conversation ID and recorded directory must
reproduce the journal fingerprint. The first imported user message must
start at byte and line zero and fall within the committed historical range.
The prompt timestamp has minute precision. Koed uses the earlier of that
time and the native creation time when it checks the age of the checkout.
Desktop can then match an existing Project Git Anchor without inferring
an exact Folder or changing the original source facts.

The [synthetic examples](../packages/mcp-server/tests/grok-build-fixtures.ts)
include hypothetical failures for rejection tests. They contain no account
data or copied transcripts.

## Pi Session Adapter

Pi persistent sessions use `sourceKind=pi`, `sourceRuntime=pi`,
`artifactFormat=pi_session_jsonl`, and `sourceAdapterVersion=pi-session-v1`.
Watcher journals complete LF-terminated records, verifies only the terminal
covered segment on each pass, consumes bounded journal pages, and advances its
independent durable live cursor only after raw ingestion and Projection succeed.
During Historical Import checkpoint recovery, a matching registered Pi journal
can supply the live boundary for a pre-existing transcript. The watcher checks
the source fingerprint and record boundary before resuming live Capture.
Without a verified boundary it waits for the import selection.
Activation and historical-frontier line counts stream from disk. Codex counts
newline bytes in each buffer without decoding the text. The API verifies
canonical Base64 by exact round trip and can parse a single verified journal
buffer without concatenating a second copy. After a
Capture Pause or disabled Capture Policy, the resume line comes from retained
journal line metadata and, only when the offset is internal to a segment, one
bounded verified segment; Koed does not replay the skipped transcript span.
User, AI Client
text, tool calls/results, and direct bash records may project. Compaction and
branch summaries, thinking, custom/unsupported records, model changes, and
other controls remain raw provenance. Entry ID, parent ID, append position,
provider/model identity, parent-session lineage, and cwd Project context remain
in metadata. Activation baseline and explicit historical import use separate
frontiers.

## Antigravity App Source Contract

Antigravity App uses `sourceKind=antigravity-app`,
`sourceRuntime=antigravity-app`, `artifactFormat=antigravity_app_transcript_jsonl`,
and `sourceAdapterVersion=antigravity-app-transcript-v1`. This preserves the
native Conversation ID without mixing App and CLI records.

After explicit App connection, Koed's Capture Hook takes a fully idle
`Stop` observation. An empty native working directory with an empty mount
list records no Folder. Otherwise the working directory must resolve to
one of the reported local Folders. The hook checks that the transcript
belongs to the App's documented store and queues only its native
Conversation ID, Folder scope, consent revision, and the byte range and
digest of the last explicit completed turn. It does not queue prompt text.
The Transcript Watcher opens only the canonical public `transcript.jsonl`,
never a hook-provided path or the full internal transcript. It verifies the
observed bytes, processes queued turns in native order within a Conversation,
and uses a signed successor across unobserved gaps rather than filling them
with an authorization from a later turn.
The watcher scans the full signal queue for the oldest turn in each
Conversation before applying its per-pass limit on Conversations.

The App shares the CLI's bounded range reader, Capture Policy checks,
signed journal, Projection and Pause handling. A multi-Folder source keeps
the original native default working Folder as its recorded Folder. The complete
observed mount set belongs to the local journal generation, not Project
membership or Conversation identity. Every mounted Folder and the
Conversation's Capture Target must allow Personal Capture, the latest
applicable boundary wins, and the server rechecks the generation's scope for
each append. If a later request has a different permitted scope, the Watcher
starts a signed successor at the verified native frontier, including an
adjacent frontier when no bytes were excluded. It preserves the original
Session, source fingerprint and prior signed bytes. The new generation ID
binds a digest of the new scope; raw Folder paths stay local and are not
included in replicated journal manifests. Earlier generations without an
explicit scope still check their original fingerprint-bound Folder metadata.
The App and CLI keep separate Capture consent and share one local MCP
configuration entry. In the opt-in [headless remote setup](headless-remote-mcp.md),
the same journal rules apply to future live Capture using delegated OAuth and
encrypted hosted storage. Remote Historical Import is disabled.
App Historical Import discovers candidates only under the documented public
transcript root. A separately authorized App import can keep a Conversation
whose historical Folder is unknown without claiming it ran with no mounts.
The CLI uses its recorded default path for Capture Policy. Folder grouping
requires a source-time Folder observation or an explicit correction. The full
mount set can be unknown on both surfaces. Historical registration, append,
and Projection stop if a restrictive Folder policy could change authorization.

For a first-turn Project Recall, the Local AI Runtime can register the
Session and an empty journal frontier before Stop. The pre-tool hook must
agree with the native first request and its pre-invocation mount scope. The
Runtime revalidates the observation, consent revision, and Capture Policy
for every mounted Folder. The CLI also checks the independent ACP working
Folder. Registration does not append a segment, project a message, or
change the existing owner-checked Project membership resolver. The usual
verified Stop path is still required for Capture.

Both surfaces use the shared source-time Folder registry for grouping.
The native `SessionStart` hook records the identity of the default Folder
and any detected Git Anchor without retaining prompt text. The watcher
uses that evidence only for the same source kind, Conversation ID, and
recorded path. The path without a startup observation still applies
Capture Policy, but does not by itself establish a Folder incarnation or
Git Anchor. Historical Import can read a previously recorded observation;
it does not inspect today's checkout to create a new original assignment.

## Antigravity CLI Source Contract

Antigravity CLI uses `sourceKind=antigravity`, `sourceRuntime=antigravity-cli`,
`artifactFormat=antigravity_cli_transcript_jsonl`, and
`sourceAdapterVersion=antigravity-cli-transcript-v1`. The provider reports the
native Conversation ID and Folder through the read-only ACP session list. The
source path is derived from that ID in the native CLI home, never from a hook
payload. The journal uses the public `transcript.jsonl`, not the separate
`transcript_full.jsonl` diagnostic file.

`koed setup antigravity` installs named entries in the native `hooks.json` and
`mcp_config.json` files. Koed records the connection only after verifying those
entries for the current `KOED_HOME`. A fully idle Stop records the mounted
Folders and a bounded byte range and digest for the last explicit turn. For
both App and CLI, it must match the consent revision, request digest and
mounted scope observed before model invocation. If later invocations of that
request report a different scope, the stop does not authorize its bytes.
The TypeScript Capture Hook does not store prompt or reply text. The watcher
requires the hook's default Folder to match the independent ACP association,
and uses the full native mount list for Capture Policy. An explicit ACP
additional-directory list must agree with the hook; an omitted list does not
establish a historical turn's scope. The Local AI Runtime
can recover queued observations even if it missed a wake signal, but ACP
does not authorize an unobserved interval. To emit a completed-turn control
for Personal Device Sync, the watcher compares the exact observed interval
against verified journal segments and checks that the durable live cursor
consumed it. Setup refuses to replace a same-name entry it does not own.
Remove revokes Capture before touching the client configuration and retains
previously captured Personal Memory.

The local journal requires an authoritative Folder and an enabled, unpaused
Capture Policy at registration and append. Ordinary registration starts at the
live frontier. Eligible live records must be
strictly newer than both the current connection consent and the conservative
Capture Policy boundary, which includes applicable policy mutations and expired
pauses. Capture drops an observed turn when its explicit request predates the
boundary, even if a reply arrives later. A source gap becomes a successor generation starting after the skipped
bytes; it does not overwrite prior signed evidence or retain the excluded span.
Antigravity Historical Import pages a verified segment at complete record
boundaries, counting expanded messages and tools against the 1,000-item
limit. The next page resumes at the committed byte and line within that
segment. If one planner record alone exceeds the limit, its tools remain
in the journal and its visible message, when present, records their count
in `omittedToolItems`. Completion verification tracks step and request
state without building Personal Conversation Items.

The durable `canonical_live` cursor advances only after verified journal
consumption. The last retained native segment is checked before extending the
source. The shared App and CLI parser projects explicit User requests,
visible assistant replies and structured tool activity. It reads named
`tool_calls` with arguments from completed model planner steps, explicit
`RUN_COMMAND` output or exit codes, and named `TOOL_RESULT` records.
A command description alone supplies no result. System notices, generic
steps, reasoning and the request's harness envelope stay out of Memory.
A turn association is discarded when its Capture boundary changes,
so an eligible reply cannot materialize a previously excluded request. This
parser does not grant Team source access or hosted capture authority. The
headless path requires a separate, current delegated `koed:capture` grant.

An independently authorized [Team Conversation Source grant](team-conversation-source-sharing.md)
may sanitize visible messages from a finalized Antigravity artifact. The
Worker reuses the visible-message parser but retains only the filtered text
and structural message fields in the separate Team derivative. A Capture
grant alone does not authorize this operation.

The [hosted Personal replication Worker](adr/0014-hosted-personal-source-replication.md)
uses the same Antigravity parser for accepted live-only App and CLI source
replicas. It materializes from the existing encrypted journal and advances
the independent `remote_processing` cursor. This path is not a second Capture
entry point or a Share Grant. Local Historical Import consent does not grant
hosted replication: the Worker rejects a separate history component or a
generation that includes a historical prefix before uploading or processing
its bytes. If Historical Import registered the main journal first, new
verified live bytes begin in a separate signed successor generation. This
keeps imported bytes local without blocking eligible live Capture. The
successor keeps the original source creation date, so rolling the journal
forward does not enroll an older Session in automatic hosted Personal replication.

The native Capture path emits a contentless completion item only when it can
verify the observed Stop range against the consumed journal. Projection uses
the normalized item to seal pending visible assistant messages. Device Sync
and Floating Kin recognize the same marker. A visible reply alone does not
establish native completion.

The segment ending at an Antigravity Stop now carries its bounded byte range
and digest in the signed manifest. The journal API verifies the range,
including earlier segments of the same generation, before signing it. The
hosted receiver rechecks the signature, stored bytes, and the completed
native turn before emitting the same contentless control item. Older Antigravity
segments without this field retain their original signatures and do not assert
a completed frontier. Pair compatible origin and receiver builds for the new
Antigravity proof; other source adapters do not send it.

After a generation is explicitly finalized at that signed completed frontier,
the next eligible turn can resume in a linked generation without changing the
Conversation or its recorded Folder. At an adjacent frontier the byte and line
positions must match. Normally, Capture finishes processing the previous
generation first. If a removed Folder now blocks that work, the server checks
its Capture Policy and allows the next authorized scope to start separately.
The previous generation keeps its original cursor. Its pending records stay
under the previous scope.

The local Historical Import API can register a separate, earlier journal
frontier for either Antigravity source kind only with the current explicit
history grant for that surface and Koed home. Appending before the live
frontier also requires the grant and cannot cross the frontier. Import reads
verified journal ranges using the artifact's parser and rechecks the grant
before ingesting items. The historical cursor stores only the positions
needed to recover message and turn identity across batches. If a live turn
arrives during an unfinished import, the watcher closes the partial journal
and continues at or after the live frontier in a successor generation.
Historical Import consumes a prefix only after the journal holds the entire
range. When permission and capacity allow, it can therefore recover the
interrupted prefix in a separate history component up to the original live
frontier. Withdrawing history preserves the live consent boundary.
A new verified local Antigravity connection grants
Historical Import by default. An existing live-only connection keeps its
history setting until the User changes it. Live Capture and Historical Import
read the registered regular profile. Memory Model workers use a separate
profile.

With explicit consent, the CLI uses Antigravity's read-only ACP session
listing to associate native Conversations with their recorded Folders.
The import uses the original canonical path for Capture Policy, even when
the Folder was removed. It rejects non-canonical paths and paths redirected
by symlinks instead of assigning the Conversation to a new location.
The shared Historical Import coordinator freezes a recent selection and
bounds each pass through the usual Capture Policy and admission checks.
Before applying the selection limit, Antigravity checks the first complete
record against the live boundary. A mixed Conversation can still contribute
its earlier prefix. On upgrade, Koed can repeat discovery for an unfinished
full selection that skipped only newer Conversations without a journal or
server run. An empty or all-skipped selection can finish locally. When a
server run exists, Koed waits for its completion before recording success.
If a native record exceeds the 4 MiB read limit, the importer records
`antigravity_transcript_record_too_large`, skips that Conversation for the
current run and continues with the next one. Invalid JSON or UTF-8 in a
complete historical line follows the same rule with
`antigravity_transcript_record_invalid`. Partial trailing lines stay outside
the prefix. Transient read failures remain retryable.
Antigravity CLI participates in the shared ordering by latest native
activity. Only complete, newline-terminated user or assistant records can
establish that timestamp; file modification time and a partial tail cannot
move a Conversation ahead. Source registration cannot exceed the saved cutoff.
The CLI imports only complete records at or before the live Capture
boundary; later records stay with the live watcher. For an existing
live-only journal, the importer writes a separate, signed history component
on the same Captured Session. Its range ends no later than the earliest
registered main journal start, including across live successor generations.
It never rewrites the live journal or advances its cursor. The history
component accepts only earlier, explicitly authorized bytes. The standalone
App discovers earlier Conversations in its documented public transcript store.
The guarded Git Anchor correction uses the first user record in the committed
historical prefix and requires the artifact's recorded working directory to
match the Conversation's recorded directory. This supports both a primary
artifact with history and a separate history component. Imported copies,
Conversations without a recorded directory, and previously corrected Git
Anchors are ineligible. The Desktop still checks the local checkout and Git
remote before recording the inference.
The same checks apply if an existing import has an unresolved Git Anchor
marked as missing before its source context is published.

## Current Codex Adapters

Sanitized AI Client-visible records may enter only through the production-owned
normalized-import capability. The ordinary API-token conversation-item route
does not admit caller-asserted normalized provenance. The internal capability
uses the versioned `koed-normalized-import-v1` adapter with
`sourceTransport=normalized_import`; this identity is distinct from native
`codex-transcript-v1` JSONL.

Admission pins the exact ATIF producer, schema, and normalizer versions and the
successful sanitization-manifest hash. It recomputes source identity, turn
identity, source hash, idempotency key, component, and canonical item key;
requires a contiguous sequence; and validates the actor, transcript
classification, and strict normalized raw shape. The repository binds the
authenticated owner and verifies the Captured Session, source thread, and
authoritative Project before persisting an import attestation. Unknown
classifications, caller-created provenance, sequence gaps, altered raw fields,
or identity mismatches fail closed.

Projection resolves the six admitted normalized classifications (system, user,
agent, reasoning summary, tool call, and tool result) through the corresponding
`codex-transcript-v1` policy rows. The stored attestation names that projection
policy contract, while the resulting Memory Event records remain authoritative
for display, embedding, and LCM disposition. This preserves truthful source
provenance without direct database seeding or pretending normalized records
were native Codex transcript bytes. Capture Policy and Personal Memory
ownership remain enforced at the common repository boundary.

Native Codex JSONL uses `codex-transcript-v1`. Paginated Conversation Source
Journals and their Historical Import records use `codex-transcript-v2`.
The Transcript Watcher appends exact, complete JSONL bytes to an owner-scoped
Conversation Source Journal. Live and historical consumers parse the retained
bytes into canonical raw items. Projection selects records for display,
Memory Events, embedding, and LCM.

Native Codex `SubAgentActivity` items use the raw canonical component in the
live app-server stream and in both transcript versions, including Historical
Import from paginated journals.

Conversation Source Journal custody does not make source bytes Team-visible.
Team access requires both an active Captured Session Share Grant and a separate
Conversation Source Access grant. Semantic expansion level and raw-source
access are independent controls. See
[Team Conversation Source Sharing](team-conversation-source-sharing.md).

Unshared Personal capture, Projection, LCM, embedding, and Recall remain
full-fidelity and do not invoke the Privacy Service. When content becomes
eligible for a decryptable non-owner boundary, Team materialization classifies
each shareable output independently, combines the pinned classifier spans with
deterministic secret detection, applies the effective versioned content policy,
and writes only sanitized encrypted derivatives. Classifier, offset, schema,
policy, or encryption failure leaves Team material pending or unavailable
without blocking Personal capture or Projection.

Codex approval-specific provider records are **Approval Activity**, not Memory.
The trusted adapter classifies approval requests, decisions, automatic
decisions and rationales, approval-specific tool results, and helper
Conversations from provider structure. Ordinary prose that discusses approval
is unaffected. The owner can see a bounded, validated activity DTO in the
Personal Conversation timeline, but Projection creates no Memory Event,
embedding work, or LCM source from the approval-specific or duplicated review
copy. The original main-Conversation activity remains eligible under the normal
Projection rules.

Approval helper Conversations retain their provider parent relationship so
Desktop can suppress the duplicate helper when the parent timeline supplies
the activity. Incomplete or unknown trusted records fail closed to a bounded
unavailable activity row; raw synthetic prompt text is never reinterpreted as
ordinary User or AI Client content. Replay, historical import, and managed
Conversation reconciliation use the same classifier and exclusion reason.
Exact Conversation Source Access remains byte-exact and does not apply this
semantic filter.

Operator correction reuses this same complete Approval Activity predicate,
including helper Conversations and every supported approval tool-event kind.
It compares snapshot consent with `sync_semantic_changes` upsert cursors, never
with transcript source-sequence values. In one transaction it excludes the raw
semantic candidate, invalidates derived Memory, revokes contaminated snapshots,
and quarantines continuous Team representations by making them unreadable and
deleting their semantic index rows. It then queues idempotent clean
synchronization. Separately authorized Conversation Source artifacts and access
grants are unchanged.

Conversation Source Journal custody does not make source bytes Team-visible.
Team access requires both an active Captured Session Share Grant and a separate
Conversation Source Access grant. Semantic expansion level and raw-source
access are independent controls. See
[Team Conversation Source Sharing](team-conversation-source-sharing.md).

The Supported Capture Hook never supplies conversation content or provider item
identity. It writes a private wake timestamp and, for Stop events, a matched
boundary under hashed source-routing identities containing only the observation
time and exact complete JSONL byte frontier. The journal consumer stops at that
frontier and persists one idempotent, server-validated
`codex-hook-signal-v1` control for the active transcript turn. That control has
no renderable or embeddable payload; it only lets Projection seal the semantic
items already read from the journal. Newer bytes are consumed separately, so a
delayed Stop cannot seal a later turn. Transcript JSONL supplies all content,
provider item identity, and chronology. If an otherwise readable row lacks a
timestamp, the journal consumer holds it until a later timestamped row permits
deterministic interpolation. If no later timestamp ever arrives, the controlled
terminal fallback assigns monotonic timestamps immediately after the preceding
timestamp while preserving source order.

Personal canonical identity is transport- and path-independent. It combines the
owning User, source kind, provider session, exact transcript position or stable
provider item identity, component discriminator, and raw record hash. Raw local
paths never participate or leave the local reader. Managed app-server lifecycle
observations and journaled JSONL reconcile only when exact provider identity
proves they are the same logical item.

Live and historical journal consumers converge on one active Personal Captured
Session for an owning User and provider session ID. Session creation is
serialized for that pair. Independent durable cursors allow live post-frontier
growth to proceed while historical import works through the pre-frontier range;
overlap is idempotent and a later live observation promotes work to live
Projection priority without another canonical item or Memory Event.

The Transcript Watcher is the correctness owner for externally managed transcript
growth. Filesystem notifications and content-free Hook wake files are hints;
bounded rescans recover missed notifications and discover new Conversations.
Generated Supported Capture Hook commands carry their installation's explicit
`KOED_HOME`, so isolated Desktop profiles wake the watcher that owns their
source journal rather than whichever default profile the hook process inherits.
Each wake services known active sources with journal or canonical backlog before
bounded discovery continues, so a current Conversation is not delayed by the
number of historical transcript files under the configured roots.
The first live observation of a transcript uses one API-token-authenticated
source registration request. The API resolves Capture Policy, converges the
Personal Captured Session, and registers its source artifact in one database
transaction. An identity conflict or artifact failure rolls back the session
creation rather than leaving an unjournaled Captured Session. Source registration
and segment transfer have an independent local rate-limit bucket so a large
first discovery cannot consume the interactive Memory read/write allowance used
by Desktop and the MCP Server.

Koed reads an AI Client only while the User has connected it. Only an explicit
setup or repair connects a client, from the CLI, Koed Desktop, or consented
headless setup, and only after the integration is verified for the current
`KOED_HOME`. The connection is recorded in
`KOED_HOME/state/ai-client-connections.json`. Removal disconnects the client
before it changes the integration, so a removal that fails or is interrupted
still leaves capture off. Status checks never connect a client. They disconnect
one only when they positively observe that its integration is gone or now
serves another `KOED_HOME`, and only if nothing changed the connection while
they ran. An inspection that cannot tell changes nothing. A configured but
unconnected client is reported as needing attention until it is connected
again. Every write takes one per-`KOED_HOME` lock and increments the client's
revision. A setup notes the revision before it changes the integration and
connects the client only if no removal landed meanwhile. A stale setup or
status check therefore cannot undo a removal. A record that is missing,
unreadable, or in the earlier status-derived format connects nothing, so those
clients must be set up again. The Local AI Runtime rechecks the record every 10
seconds and starts or stops each client's Transcript Watcher and automatic
history to match, so connecting or disconnecting needs no restart. Disconnecting
therefore takes effect within one recheck, plus any ingestion pass already in
progress. A headless remote runtime never connects a client when it starts;
its descriptor alone does not restart capture after a removal. Stopping keeps the coordinator's
state, so a client that is connected again resumes its frozen cohort.

Before launching the Local AI Runtime on upgrade, the supervisor saves the
original 30-day range for previously used profiles that lack a shared preference.
This includes clients with no checkpoint and clients connected after the upgrade.
The migration leaves checkpoints, permissions and imported Conversations intact.
An environment override still takes precedence. New Desktop installations wait
for the User to choose a range.

For Codex, Claude Code, and Pi, the first successful full discovery establishes
a fixed window anchor per connected AI Client. Without a configured range or
saved selection, the importer selects all eligible history. Each seven-day window can
fill several pages of 50 Conversations. Latest source
activity places a Conversation in a window. A shared boundary timestamp belongs
to the newer window, and the oldest finite cutoff is inclusive. Codex subagents
travel with their root Conversation. The coordinator skips empty windows and
checkpoints the active page and per-source frontiers before processing.

At startup, the first ready AI Client gives the others up to one second to
finish discovery. This also applies when a saved import needs to find its
transcripts again. At each batch boundary, Koed picks the most recent ready
Conversation across clients. Codex subagents use their root Conversation's
activity time. Projection uses a Conversation's first import time for its
priority across batches and orders turns by timestamp, with recorded sequence
breaking ties.

Restart rehydrates the selected source descriptors. A configured depth or width
change rebuilds the schedule at its original anchor and preserves completed outcomes
and previously selected frontiers. When upgrading a legacy cohort, finish its
saved selections first, then recover omitted Conversations from the original
30 days. The retained watcher activation supplies the legacy anchor. If it is
unavailable, the legacy selection remains authoritative. A later explicit depth
increase extends a profile with a known anchor. On shutdown,
the coordinator waits for an active ingestion pass but not outstanding
discovery; late discovery results and errors are ignored and no retry is
scheduled. If a live watcher registered the artifact before automatic discovery, its earlier
immutable activation frontier narrows the frozen selection and remains
authoritative. Provider-local
cursor state and run completion are isolated under `KOED_HOME`, so one
unavailable AI Client does not block another. Raw producer operations share one
runtime lease across providers even though their discovery and durable retry
state remain independent. Each lease may append only one configured complete
Conversation Source Journal page before yielding; a single complete source
record may exceed the target page size up to the source-record ceiling. The lease and byte limits apply to each batch across all windows.

For every selected source component, the watcher and the Local AI Runtime
coordinator converge on one complete-record boundary. Claude Code persists a
path-free boundary for its main and auxiliary components; Codex and Pi persist
their primary boundary. Whichever producer wins registration writes one
artifact with journal start zero and an immutable `live_start_offset`. If the
watcher registered first and the transcript advanced before discovery, the
coordinator narrows its selection to that earlier artifact boundary. If the
artifact boundary comes after the saved import boundary, the coordinator skips
that Conversation and logs a conflict. This keeps newer records out of
historical import and lets the next Conversation proceed. If a saved Claude
Code or Pi range ends within a record, Koed uses the previous complete record
before it registers the source. If the source already has an invalid boundary,
Koed skips it and logs the reason. When Pi resumes a registered import, Koed
checks the last byte of the saved range in the journal. If that byte is inside
a record, Koed saves the skip reason for that source. After a restart, Koed can
find the Pi source even if the local state lacks its artifact ID. For a
registered Claude Code source with an invalid boundary, Koed saves the skip
before it moves to the next source. Koed uses local paths
to find the transcripts. It saves the selection and the source identity without
those paths. Unselected baseline sources retain the
normal deferred behavior and register only if they later grow.

Claude Code Historical Import can find a matching session ID and recorded
Folder beyond the initial scan budget for live Capture. A resumed transcript
can contain a prefix from an earlier session. The first complete record that
matches the transcript filename supplies the Folder for historical registration.

An earlier transcript can register for live Capture before its history is
selected. When a later Historical Import selection includes that Conversation,
Codex, Claude Code, and Pi can recover the missing prefix in a separate
auxiliary source component. Each component covers only complete records up to
its parent's saved live boundary. Koed matches the source identity and checks
the first signed live segment against the transcript when that segment exists.
Live journal records and cursors keep their original identities. These
auxiliary journals stay local and outside the signed live source set. A
historical journal can recover a prefix after Claude Code closes the live
source set at SessionEnd. Antigravity uses the same split between live and
historical components and also requires its explicit history grant.

When the lookback widens, Claude Code, Pi and Antigravity use activity from the
prefix at the saved scan date. The live capture boundary also limits this
prefix. Codex waits for a complete inventory when the API cannot return a
registered transcript boundary.

When a shorter lookback removes an unfinished source, Koed settles the source
before saving the new plan. If a later range includes that source again, Koed
resumes it from the saved cursor.

If Capture Policy excludes a Claude Code or Pi Conversation during Historical
Import, Koed marks its unfinished sources as skipped. Koed records a partial
import when it already stored records from that Conversation.

On upgrade, the coordinator revisits eligible saved frontier skips once. It
also checks older Codex, Claude Code and Pi completions that may have exhausted a
live-only journal without importing its prefix. The saved lookback and
selection boundaries still apply. If the transcript no longer matches the
saved live boundary, the coordinator records a frontier conflict and
continues with the next source.

The Codex watcher uses a registered artifact's live cutoff to date its original
history when the Operator extends the lookback. It also keeps each deferred
frontier per Conversation, so growth still
registers from that frontier after Codex replaces a plain transcript with its
compressed sibling or the reverse. It adopts the frontier only when a bounded
digest of the decoded bytes before it still matches; otherwise the replacement
is deferred again.

A file created after activation uses a zero frontier and is live from its first
complete record. Post-frontier ranges, including restart recovery, advance the
durable `canonical_live` cursor independently while selected pre-frontier bytes
advance `canonical_historical`. History can therefore be paused, skipped,
retried, or incomplete without delaying live append capture.

The Claude Code watcher processes complete records and saves its progress.
If the final record ends mid-write or lacks a newline, the watcher keeps any
turn or session end signal until that record is complete.
When capture starts within a transcript, Koed counts every byte in each line
ending so that the boundary falls between records.
The coordinator advances after all raw ranges in a page have been read or skipped.
It revisits exhausted sources for downstream completion without holding the next
page behind an outstanding LCM Summary. Terminal completion still requires
Projection, embedding and LCM completion.

The automatic historical coordinator for each AI Client keeps its selection in
`KOED_HOME/state/<client>-historical-ingestion.json`, with a `progress` record
of when it last wrote, its last batch outcome, its last progress, and its last
pass failure, plus when the current run of failures began (cleared by any
progress or by a pass that runs without failing, such as while selected
sources finish downstream, which records `recoveredAt` so status stops reporting
the failure; stopping the runtime is not a failure). A pass failure records the most specific safe code available,
including the Memory API's code for a rejected request, rather than a generic
pass failure. Unfinished selections retry after the configured delay; a pass
that makes progress requests another pass immediately. If recording a failure
itself cannot be persisted, the coordinator reports
`historical_ingestion_state_persist_failed` and still retries. A failed initial
selection save rolls back the cohort and candidate map for fresh discovery.
After run completion succeeds, a failed completion-state save is retried without
repeating completion within that process; this pending state is not durable
across restart. `koed status --json` reports `historicalIngestion` per AI Client
without starting or changing ingestion. The phase is `discovering` while Koed
plans the selection, `reading` while it reads selected sources, `processing`
while it settles the run after raw reading, and `finished` once it records
every outcome and closes the run. `window` is present during windowed reading.
Its one-based `page` and `pages` are relative to that date range.
If a saved Historical Import checkpoint cannot be read, Koed logs
`historical_ingestion_state_unreadable` and holds that import without
blocking other AI Clients. Restore access to the original file or a matching
known-good copy. The coordinator retries at most once every 30 seconds
while connected. Removing a damaged file during recovery does not start a
fresh selection. A consent-scoped checkpoint must match the active grant.
If a restored checkpoint can be read but the new plan cannot be saved,
Koed retains the latest offered inventory and retries without holding up
other AI Clients. Disconnecting the AI Client cancels recovery.

When the coordinator has recorded a range, `lookbackDays` reports that range.
Legacy frozen selections use 30 days. Desktop **Settings → History** refreshes
this status while open. The inspector shows the selected client's recorded
progress, which can lag a newly saved range until the next discovery pass.
The lookback control sets the overall depth independently of the window width.
The same range applies to Antigravity CLI and App. Their consent IDs still
isolate checkpoints. Koed rescans older capped inventories once, keeping the
original scan date where recorded, completed selections and saved frontiers.
If a legacy selection was skipped without a reason, Koed rechecks it when it
falls within the chosen range. The AI Client adapter applies the current
Capture Policy before importing it. A Codex thread with unreadable metadata
stays unresolved while other threads import. Koed retries the affected source
and checks the recovered Conversation against the original scan date and
lookback. It keeps completed selections and their saved cursors. If the
metadata connection for a Codex home is unavailable, Koed retries the inventory
before planning that range. `koed status --json` reports the count of unresolved
threads separately from skipped and completed Conversations.

While a new Desktop connection waits for the User to confirm the range, or
with **New conversations only**, the Local AI Runtime starts live watchers
without historical coordinators. New Claude Code and Pi journals start at
activation so earlier transcript bytes stay out of the new journal. Existing
journals keep their original boundaries. Widening the range later can only
import history still available to the source adapter.
Desktop keeps the confirmation hold until the chosen settings match the
running service's startup policy. Narrowing a range settles unfinished sources
for the excluded Conversations across runs, retaining their cursors. A later
widening can resume them from those cursors.
See [configuration](configuration.md) for precedence and restart behaviour.

`outcomes` counts fully processed, partially imported, and skipped
Conversations. A partially imported Conversation has retained history or a
completed component and at least one skipped range or component. `skipReasons`
counts each affected Conversation once per reason and uses `unknown` for
checkpoints that did not record a reason. The original `completed` and `skipped`
counts remain available. When available, `activity` reports records read and
completed embeddings out of eligible events for the selected history. This
measures progress toward semantic Recall while LCM summaries can still be
pending. Koed omits activity when it cannot obtain complete counts.

`activity.indexing.indexed` counts a Conversation only when every selected
source, including each subagent, is ready for semantic Recall. A skipped or
partially imported source excludes the whole Conversation from this count.
For Claude Code, readiness includes every component in the saved selection,
including components whose source rows have yet to be created.
`pendingSummaries` counts the subset with unfinished LCM work. Both counts
use recorded progress and can lag behind processing.

The lifecycle and wait reason describe the latest operational state. Koed can
report `lcm_summary` when the latest source is ready for semantic Recall and
still needs LCM work. During downstream processing, a current capability snapshot
that confirms the assigned summary AI Client is signed out changes that reason
to `lcm_summary_sign_in_required`. An unfinished run with no write for 15
minutes is reported as idle. Desktop Home raises a warning once a run has failed
without progress for 10 minutes.

The local coordinator groups up to 16 successful source completions from
the same API run into one checkpoint when it can recover every receipt without
the original transcript. Codex qualifies when its artifact ID was already
saved and has not changed. Other adapters save each completion immediately.
The coordinator saves sooner on the next eligible completion
after a second, at page boundaries, before closing the run and on orderly
shutdown. If the final write fails, the runtime reports a checkpoint error
and recovers the receipts on restart. Run identity, partial progress, skips and errors still save
immediately. After an abrupt stop, the coordinator can recheck up to 15
completed sources plus any in-flight request against the API's durable
records. This does not delay raw ingestion or its database checkpoint.

The coordinator adds a source to its import run only when it reaches that
Conversation, so completion reconciliation can close the run while later
selections are still waiting. Creating a source in a closed or missing run
returns `historical_import_run_not_found`, and the provider then starts a new
run for that source. A run that is still open but cannot accept the artifact
returns `historical_import_artifact_unavailable` instead, which does not start
a run.

A Codex record too large for any batch skips the Conversation rather than
blocking newer selections. A Codex batch-ingestion request also skips it when
the Memory API returns HTTP 400 with one of `observation_only_canonical_identity`,
`canonical_identity_incomplete`, `canonical_component_mismatch`, or
`canonical_identity_mismatch`. The code is recorded as the failure reason and
logged. The same applies when the Codex parser refuses a record that contradicts
the state the batch resumed from: `codex_transcript_invalid_ordinal`,
`codex_transcript_history_mode_changed`, or
`codex_transcript_history_boundary_changed`. Records the parser resolved before
the refused one are imported first. If an interruption leaves the source in
the failed state with one of these permanent failure reasons, the next pass
finishes the skip. Other errors, including other 400 responses and errors
fetching source segments or content, propagate for retry.

Before each page,
Koed compares cursor offset with bounded SHA-256 first/last prefix sentinels.
Partial trailing JSONL holds the cursor; malformed complete records, truncation,
and sentinel-covered prefix mutation fail visibly without advancement.
Mutations outside sentinel windows are intentionally not detected by this
bounded check. Capture Policy and Capture Pause are checked before session
creation and every raw batch. Watcher writes are Personal Memory only and grant
no Team or Workspace authority.

The experimental Koed-managed conversation adapter uses
`sourceAdapterVersion=codex-app-server-conversation-v1` and
`sourceTransport=app_server`. A long-running, Koed-owned stdio app-server
connection receives stable `item/started`, `item/completed`, and turn lifecycle
events promptly while generated JSONL is journaled as the durable content
source. `item/completed` may provide exact provider identity before the JSONL
record arrives;
provider lifecycle timestamps remain distinct from Koed observation time.
Incremental text and command-output deltas are deliberately transient and are
not stored as semantic items or source observations because completed item
payloads retain the durable result. Managed Conversation UX may temporarily
coalesce assistant deltas into encrypted runtime rows bound to the exact
execution generation, turn, and provider item. Those rows are non-canonical,
never feed Projection or Memory, and resolve when the durable provider item or
turn completes.

Koed-managed prompts use the shared app-server `clientUserMessageId` / JSONL
`client_id` as their exact item identity. Codex may also persist injected setup
context as role-user response items without that id. Those records are captured
as raw-only source records without semantic provider identity and cannot be
mistaken for the User's prompt. The same rule applies to externally managed transcripts;
their explicit `event_msg:user_message` remains the authoritative prompt row.
Event-message duplicates that cannot be proven identical likewise remain
observations rather than second canonical rows. Unique JSONL-only records retain
canonical raw rows so Projection Policy can select them later. Codex subagent
lifecycle activity uses the same raw canonical component in the journal and
app-server stream. JSON-encoded tool arguments and standard Codex command results
are normalized into structured tool metadata for Projection, while their exact
strings remain in encrypted raw provenance.

The persisted rollout and Conversation Source Journal are the reconciliation
and recovery source. Managed journal consumers use `sourceTransport=transcript`
and attach exact chronology and transcript-only context to canonical keys. A
persisted `task_complete` or `turn_aborted` record is the terminal authority.
The server releases held rows only after that evidence is consumed and
persisted. The managed runner performs the normal release; the Projection
worker can complete it from the same durable evidence if another reader won the
cursor race or the runner stopped between persistence and release. Display,
turn sealing, embedding, and LCM therefore cannot race ahead of durable source
capture. Resuming a managed session verifies the provider thread and Captured
Session, uses the selected AI Client instance's configured Codex home, and
resumes from the database-backed journal consumer cursor. A crash before cursor
advancement causes only an idempotent replay.

Oversized raw items are bounded to 64 transport chunks of 256 KiB each and a
16 MiB logical-item ceiling. The server derives and verifies one chunk-group id
from the logical source, source-item hash, transport, chunk count, and encoding.
Projection reconstructs only a complete exact group and fails closed on missing,
duplicate, oversized, or cross-group chunks.

The installed Codex binary must generate a compatible app-server JSON Schema,
including the experimental declarations consumed by the adapter, before a
managed connection starts. Koed checks the request methods,
notification methods, lifecycle timestamp fields, and ThreadItem variants used
by the adapter. Missing protocol capabilities fail before app-server ingestion
begins. The app-server remains local stdio; it is not exposed to Electron,
browsers, or Team clients.

Codex app-server workers use `sourceAdapterVersion=codex-app-server-v1` and
`sourceTransport=app_server`. Koed records app-server thread/turn calls and
notifications used by memory Questions and LCM summaries before persisting the
derived answer or summary. Token usage notifications are also recorded into
`workflow_token_usage` and linked to the raw app-server notification when the
source item is available.

Question-answer and LCM app-server events are background workflow telemetry, not
user chat threads. Their raw events and token usage are retained, but their
incremental deltas and completed answers must not be projected into the Chats
graph as standalone conversation memory events. The Questions table and LCM
node tables are the projected stores for those workflows. Explicit
`workflow:*` Projection Policy rows keep their telemetry outside conversation
memory without relying on client-supplied Projection state.

Capture Policy is enforced again at canonical raw persistence, including an
active Capture Pause after a Captured Session was created. This is the common
defence for watcher, managed, historical-import, and internal-workflow
transports; API metadata cannot bypass it.

## Derived Memory Events

`memory_events` are semantic retrieval units, not raw hook fragments. User
prompts project as standalone `user_turn` units. Agent work projects as ordered
`agent_turn` units containing agent messages, human-readable reasoning
summaries, subagent messages, tool-call/tool-result content, and final assistant
messages that occur after a user prompt until the next user prompt or turn
boundary. Within an agent turn, projection keeps tool calls and tool results in
the same embeddable semantic bundle as the related reasoning and final answer so
retrieval sees the whole evidence chain. The bundle metadata carries an ordered
item manifest with source ids, actor/kind, tool names/call ids when available,
source chronology, and text offsets so renderers and evidence expansion can
still distinguish agent prose, tool calls, tool results, subagent output, and
final assistant text. A user interruption submitted while the agent is running
is also a `user_turn` boundary: agent work before the interruption and agent
work after the interruption become separate semantic units.

Telemetry, lifecycle noise, raw reasoning content, encrypted reasoning, and
rolling model context should remain raw records or metadata unless there is a
deliberate retrieval reason to project them. Incremental app-server deltas are
raw telemetry; if an app-server-backed conversation is projected into chat
memory, use stable completed records rather than partial deltas.

Koed intentionally projects human-readable Codex reasoning summaries into chat
messages and semantic memory. These summaries explain agent intent, tool-use
rationale, and investigation direction in a way that is useful for future
retrieval. Koed distinguishes them from raw reasoning by following Codex's own
shape: `summary` / `summary_text` / `AgentReasoning` records are displayable
summaries, while `content` / `raw_content` / `AgentReasoningRawContent` /
reasoning text deltas are raw reasoning and stay raw-only.

Each projected memory event that came from canonical source records should link
back through `memory_event_sources`. A turn-bundled semantic event therefore
links to every canonical `conversation_items` row that contributed text to that
bundle. Exact provider payloads and additive provenance remain on the attached
observation rows. Apart from reconstructing one canonical transport-chunked
item, observations never feed Projection and are never independent embedding,
LCM, recall, graph-export, or sync sources.

Agent-turn `memory_events` are sealed only on a semantic flush condition:
transcript terminal control, next user
prompt/interruption, a token-limit rollover, or the stale catch-up timeout.
Session, thread, Project, and batch boundaries isolate pending queues but do not
themselves seal an incomplete turn. Journal consumption may continue
creating idempotent `messages` and `tool_events` while leaving an incomplete
agent bundle pending until one of those seal conditions arrives. During Historical
Import, old message timestamps cannot trigger the stale timeout while the source
cursor is still short of the registered history boundary. Projection checks the
cursor in the same database snapshot as the selected items. Explicit completion,
new prompts and token limits still apply. Once the cursor reaches that boundary,
the normal timeout can seal an old final response without another User message.
Both legacy and paginated Codex transcripts use `task_complete` and `turn_aborted`
as explicit turn boundaries during selection and Projection.
The stale catch-up timeout is based on the newest source item in the pending bundle, so an
active long turn does not seal merely because its first item is old. The Worker
schedules a one-shot recheck for the earliest pending deadline so a quiet
installation does not require another Conversation to finish this work. The
next pass still checks the actual latest activity and all normal admission
rules. If adding
the next complete source item would cross
`MEMORY_EVENT_MAX_TOKENS`, projection seals the current bundle and rolls the
overflowing item into the next `agent_turn` bundle. `MEMORY_EVENT_MAX_TOKENS` is
a soft bundle target: it is not a reason to split a single source item. If one
source item exceeds that target but still fits within `EMBEDDING_MAX_TOKENS`, it
is kept as one memory event. Only a source item that exceeds the embedding hard
cap is split, and those forced split fragments keep the original item metadata
plus explicit split index/count metadata.

The worker reacts to PostgreSQL Projection-work notifications and performs a
durable catch-up pass when it starts or reconnects, so a lost notification
cannot strand pending or previously failed raw rows. Debounced semantic rebuilds
use a timer for the exact next due time rather than periodically scanning.
`MEMORY_RAW_PROJECTION_BATCH_LIMIT` and
`MEMORY_RAW_PROJECTION_ACTOR_LIMIT` bound each background pass. Local app-server
answer and LCM workers also ask the API to project the exact raw rows they just
persisted before they write the derived answer or summary.

The same worker pass reconciles downstream queue admission from PostgreSQL. It
lists every eligible source still missing an embedding and every personal LCM
scope with eligible Memory Events not yet covered by a leaf, retaining each
source's durable work class and the same deterministic job identity used by
initial Projection dispatch. PostgreSQL remains the retry source after
Redis/BullMQ or the local queue rejects admission, exhausts retries, or
restarts, without admitting the same source under a second normal-priority job.
For the local queue, recovery skips embedding jobs already pending or active
under the corresponding Projection job key. Session progress notifications
request a targeted pass; they do not replace full recovery or downgrade a
pending full pass.
A complete
embedding response replaces all chunks for that source atomically. Reconciliation
and historical semantic-readiness counters require current model, dimensions,
version, source hash, active vector rows, and one complete contiguous chunk set.
A partial, stale, deleted, or vectorless response cannot hide the source from
reconciliation. LCM dispatch first excludes Memory Events already covered by
an active leaf, then checks session readiness, source authority and semantic
eligibility before ranking the remaining events in the same database snapshot.
The coverage scan can stream uncovered events without materializing every
payload. Dispatch reads approval metadata once per candidate event and source item,
retaining both exclusion checks even when only the source identifies an approval.
Dispatch is
bounded by `MEMORY_LCM_COMPACTION_MAX_EVENTS` (default `1000`, maximum `10000`),
and invalidating an old leaf creates a new dispatch generation.

## Work Classes And Historical Backpressure

When Historical Import locks a source to validate a page or state transition,
it reads the source and cursor without estimating the embedding queue.
The returned source status still includes the queue position and capacity
estimate, including when Koed recognises a replay. Each status query groups
active embedding chunks by Memory Event and source hash. Only complete
coverage of the current revision removes an event from the estimate.

Historical page writes acquire Session locks before item and observation
identities, including when a bulk write falls back to individual records.
This lets live Capture and Projection finish work on a Session without
waiting for an item held by a page queued behind them.

Koed assigns work to four ordered classes: interactive Recall/Memory Questions,
live Capture Projection, normal embedding/LCM work, and historical
import/backfill. Lower numeric priority wins. FIFO is only the current
within-class tie-breaker for both queue backends, not a final semantic ordering
guarantee. A registered source classifies complete records before its immutable
registration frontier as `historical_import_backfill`; records after the
frontier, including recovery after downtime, are `live_capture_projection`. A
source first discovered after registration has a zero frontier and is live from
its first complete record. The coordinator persists that explicit
classification on each raw row. Projection selection never infers it from
source event time, insertion order, source path, or metadata.

During Historical Import, Projection validates token usage against the
owner, visibility, session, turn and source item together before inserting
up to 128 records per statement in the same transaction. Projection checks
integer ranges before queuing each occurrence. The Personal usage index
skips only duplicate occurrence keys for the same owner, retaining fresh
rows. Additional references, other conflicts and failed validation still
require individual processing.

The Worker commits a bounded Historical Import Projection pass in one
transaction. It holds session, item and shared policy locks until commit.
Dispatch and progress reporting use the committed result. If an item fails,
Koed rolls back the pass and selects again using the usual per-item error
handling and the original deadline. A page containing a previously failed
item goes straight to per-item handling so a slow rejection cannot consume
the same budget twice on every pass. Lock timeouts, deadlocks, cancellations
and unexpected connection loss leave unfinished work available for retry.

The transaction shares a lock with other historical passes. Approval Activity
correction takes that lock exclusively before touching source rows, preventing
a conflict with the order in which Projection locks backlog counters. A
multi-session pass locks those counters in session and visibility order.
Projection waits for all encrypted chunk reads before releasing the connection.
Live and targeted Projection keep their per-item behaviour.

Historical Projection locks Captured Sessions before their Conversation Items
and then locks the backlog counters. This matches the order used by Personal
Device Sync publication and source exclusion. If another transaction holds
a conflicting Session or source row lock, a time-bounded pass stops before
that selection unit. Earlier complete units can commit and the remaining
items stay pending for a later pass. Projection checks ordinary item revisions
together under row locks in ID order. Logical items assembled from multiple
records retain individual checks. Repeated plaintext display and event writes
use named statements on the transaction connection. Fresh historical
plaintext messages are inserted in groups of up to 64. A conflict rolls
back the group before applying the usual ordered identity checks and
upserts. Encrypted display writes retain per-message payload handling.
A tool name on the current item takes precedence
over lookup by call ID. Historical plaintext tool writes resolve missing names
in one query per pass, matching each call within its owner and session and
preferring the earliest observed name. Evidence links are inserted together per event and
role, preserving their input positions and checking owner and visibility.

For small batches of new, ordered plaintext tool pairs, Historical Projection
inserts calls together and then updates them with their outputs. Keeping the
two operations preserves Personal Selection change tracking and graph
notifications. Encrypted display writes and mixed histories use ordered
upserts. If a call already exists, a savepoint rolls back just the tool inserts
before ordered upserts resume in the same pass. Other write failures still
roll back the pass before per-item retry.

Historical Projection inserts up to 32 new Memory Events per statement,
checking session access and linking evidence in the same statement. It
matches returned IDs by idempotency key before storing encrypted content
and supporting evidence within the transaction. A time-bounded pass finishes
the current segment’s event writes and encryption before checking whether
another segment fits. It writes processing outbox records together before
the pass commits. Existing events reuse their prepared data with the usual
refresh and invalidation rules inside that transaction. Failed
validation still rolls back the page and retries individually. Successful
inserts and refreshes reuse the submitted payload instead
of fetching the same JSON again. Duplicate recovery still reads the stored
payload. Dispatch still starts from committed work.

This fixed-class and bounded-admission foundation does not implement aging,
token-cost fairness, per-User or tenant shares, reserved interactive serving
capacity, or dynamic dispatch priority. KOE-355 owns those guarantees.

The API's direct Projection endpoint is live-only, even when callers provide
explicit row ids. Historical rows remain pending for Worker admission. The
worker always drains a bounded live Projection pass before considering one
historical batch. It admits that batch only when live raw-Projection rows and
pending interactive Memory Questions are at or below configured thresholds, the
configured API `/ready` endpoint is healthy, queue probing succeeds, and the
Embedding Service is healthy. Live rows that a Projection pass left waiting for
an agent seal are left out of that count while their turn stays open. Projection
records this on each row (`agent_seal_waiting_at`) and clears it when the row is
projected or fails. An open turn has no completion signal and recent activity
within `MEMORY_AGENT_TURN_STALE_MS`. Such rows need no Projection capacity.
Rows that Projection has not scanned yet still count, including user, system
and raw-only rows, and turns are scoped to their owning User. Without this exclusion, continuous agent activity
would pause history indefinitely. When the turn completes or goes stale, its
rows count again, and the live pass still runs before every historical batch.

During automatic catch-up, dispatch and progress reconciliation for one
committed historical batch can overlap the next Projection pass. The Worker
still rechecks live work, health and the historical lease for every batch.
It waits for the previous dispatch and progress before submitting another,
before recovery scans or rebuilds, and when stopping. A failed dispatch
leaves committed work recoverable from the processing outbox; the progress
scan can also rediscover affected sources after a restart. Manual one-pass
runs wait for all their work. After a failed pass, notifications do not
bypass the retry delay (250 ms initially, capped at 10 seconds). The retry
reads the durable backlog and checks live work first.

Before producing each raw historical batch, the Local AI Runtime calls the
authenticated, local-only `GET /v1/historical-import-admission` contract. Its
content-free `{ admitted, reason }` response applies the same shared admission
policy to current API/repository reachability, queue health, Embedding Service
health, usable current-model capacity profile, and live Projection pressure.
The decision is advisory rather than a reservation, so the Local AI Runtime
holds one provider-neutral producer lease across policy evaluation, admission,
and the resulting batch operation. Codex, Claude Code, and Pi therefore cannot
produce concurrent historical batches after observing the same available
capacity. The runtime neither calls Operator-only `/ops/status` nor probes the
Embedding Service or reconstructs Worker policy itself. A denied decision
pauses only new historical production; it does not make `/ready` fail or stop
live capture.

For Codex, the Local AI Runtime groups the source setup transitions from
discovered through importing into one admitted metadata pass. The API checks
Capture Policy under the same lock as settings changes, applies the three
conditional transitions in one transaction and refreshes run counters once.
An interruption leaves the source discovered or importing. Setup yields to the
scheduler before any raw batch, which checks policy and admission again.

The authenticated, local-only `GET /v1/embedding-state` contract reports the
same signals as content-free Diagnostic Status. It returns Embedding Service
health, pending embedding counts and estimated tokens, the 15-minute
throughput, the calibrated capacity, a drain estimate, embedding queue counts,
the live and historical Projection backlog, and the current historical
admission decision. The decision and `projection.liveClients` use the same
backlog sample. This list contains the known AI Client IDs with runnable
live rows. It excludes historical rows, parked rows and unknown source kinds.
It identifies the source of queued work and cannot tell whether a User is
currently typing. Live rows waiting for an open agent turn are reported as
`waitingForAgentTurnRows`. The counts are deployment-wide, so the route
returns 403 when the deployment has more than one User. `activity` is
`unknown` when backlog telemetry is missing and no queue shows work.
`koed status` includes this snapshot as `embeddingState`, `null` when the API
cannot report it, or leaves it out when the deployment does not offer it. Koed
Desktop shows it under **Preferences → Services** only when it is offered. It
is not a health gate, so it never changes the service health count.

Historical progress reconciliation uses the Conversations touched by
ingestion, Projection, embedding and LCM completion. The Worker also scans
unfinished sources in bounded pages to recover after startup, reconnects and
missed notifications. It computes source completion and LCM finalisation
eligibility from the same verified progress while holding the import owner
lock. Routine Desktop and CLI activity estimates use recorded counters and
the committed historical cursor to estimate which Conversations are searchable.
Exact progress remains available through the historical run detail endpoint.
A recorded estimate can lag during import and is separate from the run's
terminal state.

The Projection outbox still dispatches new embedding and compaction work on
every pass. During active historical draining, the Worker coalesces the
broader recovery scans over a 30-second interval. It checks again as soon as
history stops making progress, live Projection advances or queue admission
fails. When historical compaction commits new LCM placeholders, the Worker
requests local summary work through the work signal in `KOED_HOME`. The
Local AI Runtime coalesces signals and keeps its periodic recovery poll. The
connected AI Client still performs synthesis.

Admission and Worker pressure checks read pending historical row and byte
totals per Captured Session. PostgreSQL maintains these totals in the same
transaction as each source change. The migration initializes them from
existing pending and errored rows. Excluded and personally deleted rows do
not count. The read still checks session validity, measures sessionless rows
directly, and examines live turns separately for pending agent seals.
To order Users for historical work, the Worker reads the oldest eligible
item in each pending session and considers sessionless items separately.
The oldest observation per User still wins, breaking ties by User ID.

Historical batches meter every physical raw row and all raw JSON, text, and
transport-chunk bytes before admission. Completed-turn segments remain atomic.
For historical batches without explicit item IDs, PostgreSQL first estimates
which Captured Sessions could fill the row limit using only pending row
counts. Statement triggers on Conversation Items maintain these counts and
payload byte totals per owner, session and visibility. The final selector
applies the byte limit to the eligible rows. The migration initializes both
totals under the index build lock. Changes roll back with the source write;
drained sessions leave no counter row. A session keeps its first
import admission time even after earlier pages have been projected. Sessions
with the same admission time stay together so their events can be ordered
across sessions. This estimate only narrows the search: normal eligibility,
turn boundaries and byte limits still apply. If the selected sessions do not
cover all pending work and cannot supply enough eligible rows or an actionable
segment, PostgreSQL returns no payloads and Koed retries over the full queue.
Koed also uses the full selection for sessionless historical rows.

The tool name lookup indexes a fixed-size digest of the tool call ID so that
long imported IDs fit in the index. Projection verifies the full ID before
using a linked tool name.

Personal Selection reads owner and session IDs directly from source rows
instead of converting complete transcript payloads to JSON. An edit still
records the previous session before the new one, even when both are the same.
Unchanged rows do not generate changes.

Historical Import targets 4 MiB of journal data per pass. The default source
upload limits are 500 items and 3,800,000 bytes. Historical Projection selects
up to 500 rows and 4,000,000 bytes by default. Larger batches reduce round
trips but can delay the first results. Live Capture keeps its own limits.

For bundled-local PostgreSQL, Koed probes the running server at startup and
requests LZ4 compression on its service connections when supported. It leaves
external databases, explicit server compression settings and connections with
Operator-supplied `PGOPTIONS` alone. This applies to new compressible large
values (TOAST), not just Historical Import. It does not rewrite existing rows.
LZ4 can modestly reduce Projection time and storage, depending on the data;
it does not accelerate embedding inference. A physical database or backup
containing LZ4 values needs an LZ4-capable PostgreSQL build to read them.
Changing the default back does not convert those values.

PostgreSQL ranks the pending segments using their ordering fields and byte
counts, then reads the admitted payloads in the same database statement.
A batch admits segments in chronological order while their cumulative rows and
bytes fit the configured caps. When the oldest pending segment alone exceeds a
cap, Koed admits that segment by itself as the whole batch. Otherwise one large
turn would block every later segment, even at the maximum caps. A segment that
an earlier pass left waiting for an agent seal, with no rows added since, makes
no progress. The first segment after it that can progress is admitted on the
same terms, even when it exceeds a cap, so a turn that stays open does not
block later work. Earlier waiting segments in the same Conversation thread
are admitted with it, so a new user prompt can close them before it is
processed. PostgreSQL computes the first actionable segment once per batch.
The waiting segment is still checked on every pass, so it
projects when its seal arrives or the turn goes stale. When a pass first marks
a historical row as waiting, the Worker schedules a follow-up pass so later
segments can progress in a quiet installation. Rows already marked as waiting
do not schedule another pass. Runtime is
an atomic-segment boundary. Koed finishes the current segment before yielding.
If waiting segments use up the runtime budget, the first actionable segment
still runs. Admission backlog counts exclude rows attached to invalidated or
deleted Captured Sessions.
Concurrency is one database-leased Worker slot across processes; a crashed
Worker releases its session-scoped lease when Postgres closes the connection.

Historical Import status calculates the pending embedding queue once per read
and uses it to estimate each source's position. Source readiness still checks
the current Projection, Embedding, and LCM state.

Projection writes durable processing-outbox rows before marking raw rows
projected. For untargeted historical batches without logical chunks, Koed
marks successful rows together only in the transaction that writes their
events and outbox. If a source row rejects that update, Koed rolls back the
page and retries with immediate per-item status writes so other rows can
progress. A database interruption leaves the page pending for retry. Chunked
sources still update immediately so lower-priority copies are superseded
before processing continues.

Policy-eligible embedding and compaction jobs use deterministic ids. For
historical work on the local PostgreSQL queue, job admission and outbox
acknowledgement commit in one statement. Queue IDs preserve admission order;
conflict locks use queue name and job key order. A failed statement leaves the batch
available for retry. Other dispatch paths acknowledge the outbox only after
every required job is admitted. The Worker replays unacknowledged rows at startup
and on catch-up passes after the previous dispatch has settled. While Historical
Import dispatch overlaps Projection, the Worker defers replay to avoid racing
the active dispatch. Periodic recovery joins that dispatch before replay.
Graceful Worker shutdown stops new catch-up
passes and waits for all started queue writes to settle, even if one fails.
A failed dispatch is logged and remains recoverable. Shutdown still closes
the queues and then the database connections. A stopped
worker leaves unprojected historical rows pending; its next pass reevaluates
pressure and resumes safely. Historical Projection propagates its work class to
embedding and LCM queue jobs. Compaction selection is also class-scoped: a live
job can consume only live-lineage Memory Events, while a historical job can
consume only historical events. LCM Placeholder nodes persist that explicit
lineage, rollups combine only same-class children, and derived node embeddings
reuse the triggering class across queue retries and process restarts. Normal
LCM compaction retains its fresh-event tail until leaf thresholds are reached.
After a historical source reaches its immutable registration frontier and all
raw, Projection, and embedding work is complete, Worker submits one
source-scoped deterministic finalization job. Committing a historical event's
embedding wakes the Worker to check that source even after the final upload.
The job flushes only residual,
same-class events for that source session, including spans below normal tail or
leaf thresholds; live-tail behavior remains unchanged.

Historical admission and progress telemetry contains only class names, row and
byte counts, durations, and pause reasons. It must not contain transcript
content, source paths, queries, credentials, or raw payloads.

Durable `historical_import_runs` and `historical_import_sources` records own
state transitions, bounded counters, retry/failure data, source ranges, and
lifecycle timestamps. Registration immutably records source fingerprint,
source-session identity, complete-record frontier offset, and bounded prefix
sentinel hash. New
source registration is serialized with run transitions and is accepted only
while the run is `discovered`, `eligible`, `queued`, `importing`, or `paused`.
Terminal `completed`, `failed`, and `skipped` runs cannot gain stranded sources;
an immutable source may be observed at a moved path after its failed run is
explicitly retried into `queued`. Historical imported ranges/checkpoint and
Transcript Watcher live cursor are separate
transactional streams; neither can advance, rewind, or overwrite the other.
Source growth is accepted, while truncation, rotation, sentinel-covered prefix
mutation, and stale submissions fail visibly without changing either stream.
A historical import batch may instead name a range of complete records in a
verified journal segment (`kind: "journal_range"`), for records the Local AI
Runtime cannot send as a batch. The API reads the range from the Conversation
Source Artifact, builds the raw records with that AI Client's parser, and
commits them with the parser state, counters, and historical checkpoint in the
one batch transaction. A Claude Code or Pi range covers exactly one record.
For a Claude Code `api-request-blob` range, the API advances the checkpoint and
leaves the record in the journal. The API creates zero Conversation Items for
that record. A Codex range covers the records that resolve together and carries
their thread kind. It also carries the assistant message preference when a
response item outside the range affects how the API stores assistant events.
The API rejects other ranges before it writes any data.
The automatic coordinator identifies a source by Conversation Source Artifact,
never by a local path; its durable selection stores only path-free source and
Project identity. Status and canonical raw/Captured Session provenance use only
a basename-style redacted label, stable fingerprint, and path-free detected
Project fields. Historical routes are available only in `developer` and
`local_personal` profiles and require owning User authentication.

Committing a historical batch, an embedding, or a Session LCM Summary can
wake the Projection Worker to recheck an importing source. The local database
notification carries the internal Captured Session ID. The Worker uses that ID
to find the affected sources and checks committed Projection, embedding, and
LCM coverage before completing them. If the subscription fails, the Worker
reconnects and scans unfinished sources in bounded pages.

Every historical-import HTTP 409 carries a machine-readable `code`. A rejected
run or source transition reports one of three codes:

- `historical_import_transition_already_applied`: the record is already in the
  requested state.
- `historical_import_completion_pending`: the record is still in the expected
  state, but downstream work must finish before `completed`.
- `historical_import_state_conflict`: another state change won.

Importers treat only pending completion, or a legacy 409 without a code, as
"retry later", and they treat an applied completion as done. Any other code is
reported as a diagnostic. The coordinator then moves on to later sources, so
one conflicted source cannot block the pass.

Import evaluates effective Capture Policy and Capture Pause before eligibility
or queueing and again before every raw write batch. `disabled`, `ask`, active
pause, or non-personal visibility fails closed. Capture Policy mutation and
batch persistence share an owner-scoped transaction lock, preventing a policy
change from interleaving between evaluation and writes. Raw persistence,
run/source counters, and checkpoint advancement commit in one transaction.
Retries compare offset and checkpoint-prefix hash; exact raw-ingestion retries
are read-only replays, while stale, mutated, or truncated checkpoints fail.
Source event time
(`event_time`), API observation (`observed_at`), historical observation
(`import_observed_at`), Projection (`projected_at`), and embedding timestamps
remain separate.

Raw-ingested and projected record counts use observation units, not distinct
canonical items. A record counts toward Projection progress when its canonical
item is projected or retained as raw-only, or when the observation was
intentionally stored without an item as `identity_unresolved`. Several
observations can therefore complete through one canonical item. The repository
scopes observations by owning User, the Conversation Source Artifact's Captured
Session, and the observation's Historical Import Source ID. Embedding and LCM
progress still count historical Memory Events across the Captured Session so
LCM finalization cannot bypass another source's pending Embedding.

Both source completion and LCM finalization admission require the historical
cursor to reach its frozen frontier and no source observation to be waiting on
Projection. A replay of an acknowledged cursor does not add records. An
advancing batch can reuse an existing observation identity in the same Captured
Session without recording a separate observation. A replay from another
Captured Session is rejected. Observation writes and cursor acknowledgements
commit together. If the source's terminal count falls short, Projection is
complete only when the same User and Captured Session have at least one durable
historical observation and all their historical observations are terminal. This
does not increase the source's recorded terminal count. Before the cursor
reaches the frontier, status still reports partial counts, but does not run
Projection completion checks.

Source status by ID or artifact identity, source status in run detail, and
acknowledged batch replays read Projection, Embedding, and LCM progress in one
database statement without persisting the counters. Worker reconciliation uses
the same calculation and persists counters on retry without rewriting
observations or cursors. Completion and LCM finalization use progress computed
from the same database snapshot.

Embedding and LCM progress remain separate gates. The terminal `completed`
import state requires semantic and LCM completion; reaching the historical
frontier alone reports raw ingestion only. Historical ingestion and Projection
remain chronological. The processing outbox persists source event time and
recovers eligible historical Memory Event embedding work newest-first.
The API reads owner-scoped source details and the historical parser cursor
before a transition or batch write. This preflight does not calculate queue
position or live progress. The write still validates the locked source and
returns the usual status, including the queue estimate, by default.
For item batches, importers that already know the next parser state request
`?response=receipt`. The receipt omits the queue estimate. When the cursor
advances, `replayed` is false and `itemCount` counts the canonical Conversation
Item records the full response would return. Duplicate observations can count
the same item more than once. Observation-only records do not count. Replaying
an already committed batch returns `replayed: true` and `itemCount: 0`.
Journal ranges always return the committed cursor because Koed parses those
records.

KOE-354 owns throughput calibration and semantic-readiness ETA; KOE-355 owns the
full cost-aware dynamic scheduler and aging/fairness policy.

Detected Project data is immutable capture provenance on import source, raw row,
and Captured Session records. It is not mutable Personal Project assignment,
Team Workspace resolution, or authorization. Import creates Personal Memory
only and cannot create Workspace Access or Share Grants.

Fresh watcher activation records the complete byte frontier of every discovered
existing transcript before canonical live ingestion begins. Automatically
selected transcripts are durably registered against that frontier; unselected
transcripts are not registered merely because they exist. If an old transcript
is first discovered after activation, Koed records its current complete-record
frontier and waits for subsequent growth rather than treating prior bytes as
live. Only a transcript whose source start time is after activation begins live
ingestion at byte zero.

When a display item is deleted, Koed excludes the underlying raw source item
from semantic memory immediately and invalidates affected Memory Events and
embeddings. A durable rebuild job then waits for
`SEMANTIC_MEMORY_REBUILD_DEBOUNCE_MS` before the worker creates replacement
Memory Events from the surviving source items and embeds them through the normal
embedding workflow.

## Token Usage

`workflow_token_usage` stores token attribution by workflow, model,
session/turn, and raw `conversation_items` source where available. It also marks
the usage source, accuracy, and kind so provider-reported turn deltas can be
kept distinct from cumulative snapshots and local estimates. This keeps token
attribution separate from retrieval text while allowing future
pricing/benchmarking by workflow, model, Question, LCM summary, and source raw
record. See `docs/token-usage-attribution.md` for the current attribution
boundary.

## Token Bounds

Within one historical Projection transaction, Koed can reuse exact counts
for the same text and resolved model. An omitted model and the explicit
default share an entry. The lookup holds at most 4,096 entries and one
million UTF-16 code units of text and model names. It is discarded with the
pass. Explicit encoding overrides bypass it, and heuristic results are not
cached. Chunk boundaries still use the same tokenizer and limits.

For repetitive historical text, Projection also reuses counts for individual
pieces identified by the tokenizer's encoding pattern. Before a full tokenizer
is loaded, the counter can restrict its vocabulary to the byte substrings of
a short piece. Only these substrings can participate in a merge. It uses the
original ranks and tokenizer, with a limit of 32 bytes per piece and 12,000
substring checks per pass. Longer pieces, high diversity or budget exhaustion
return to ordinary tokenization. Only the bundled vocabulary index can be
reused between passes, never source text. A rejected cold probe does not
contribute to the subsequent sample of 2,048 eligible pieces per encoding
with a full tokenizer. If fewer than a third are distinct, the pass
checks the next pieces in windows of 256. If at least a third miss the
cache, it counts the entire current text and remaining texts for that
encoding normally. Otherwise it can retain up to 20,000 short pieces per
encoding. At capacity, it counts new pieces without storing them. A separate
limit of one million input code units applies across both encodings. Special tokens or
ambiguous piece boundaries use normal whole-text counting. No text or
counts are shared between passes.

Koed's operational Qwen cap is 32768 tokens. Runtime configuration defaults
semantic Memory Event bundle rollover to 2048 tokens and embedding requests to
4096 tokens. Values above 32768 are clamped. Projection keeps source-item
boundaries intact at the 2048-token bundle target. It only splits inside a single
raw source item when that item alone exceeds the embedding hard cap, then links
every forced fragment to the same raw source item or items with split metadata.

Embeddings and LCM both derive from eligible canonical `memory_events`, but
their representations are intentionally independent. Embeddings may use
`metadata.embeddingContent`; LCM token thresholds and summaries use
`memory_event.content`. Neither path consumes raw transcript JSON or provenance
payloads. The packer must not overlap or
re-split semantic events: it may group several small semantic events together,
but it flushes before adding another event that would cross the leaf token
threshold. If one semantic event is slightly over the threshold because of
tokenizer drift or a defensive projection edge case, it remains a single leaf
source item and the LCM summary worker's larger prompt budget/token-bounded
fallback handles it. LCM prompts include lightweight anchors such as source id,
turn id, actor, and creation time, but not bulky metadata payloads.
These deterministic outline labels are prompt provenance, not LCM lexical
anchors. The LLM alone selects the lexical anchors stored with a completed LCM
Summary; Koed only validates exact grounding and bounds before adding them as a
separate section of that summary's embedding input.

## Fresh Reset

This project is still a PoC/MVP. If the raw ingestion schema changes before
release, a fresh local reset is acceptable. This also applies to completed LCM
Summaries created with an incompatible pre-release shape: the release contract
remains `lcm-semantic-summary-v1`, and incompatible local summaries must be
reset/replayed or explicitly regenerated rather than read through compatibility
code. Prompt/model/schema generation metadata and embedding composition/revision
metadata remain separate, so changing a prompt version alone does not imply an
automatic historical regeneration.

```bash
docker compose --env-file .env -f examples/docker-compose/docker-compose.yml down -v
docker compose --env-file .env -f examples/docker-compose/docker-compose.yml up --build
```

Preserve `.env` before any reset if it contains local API tokens or developer
configuration.

For a truly fresh hook replay, also remove the local hook optimization cache:

```bash
rm -f ~/.koed/capture-state.json
```

## Recorded repository assignments

On the Project integration branch, a new Codex Captured Session stores one
`repositoryAssignment`. The API session inspection response includes the
recorded automatic identity, optional User override, effective identity, state,
and assignment version. The effective identity is the override when present;
otherwise it is the recorded automatic identity. An unresolved override still
suppresses a portable automatic identity. Reset restores the recorded state.

The Codex Transcript Watcher resolves the transcript's cwd through the shared
local Project discovery boundary before live registration. The Supported
Capture Hook remains a content-free watcher signal. It does not maintain its
own device salt, Git policy, or assignment state. Registration retains original
cwd and resolved Git root, originating checkout/device provenance, and a branch
observation separate from the matching identity.

Capture stores the automatic identity only on creation. External-session
convergence and idempotency-key replay preserve the automatic identity, override,
and assignment version. Existing native/logical session provenance is consulted
even for a newly ingested row after invalidation. Changing capture keys cannot
assign a historical Conversation from today's checkout. Explicit logical-session
registrations use the same transaction locking boundary as native convergence.

Later observations are deduplicated in `session_repository_observations`, bound
to the owner and Session. Identity disagreements become capture conflicts;
branch observations do not replace the recorded assignment. Existing source
artifact registration also records observations after ownership and Capture
Policy checks. No capture path unions identities or silently resolves history.

Migration 0045 adds persistence and indexes without assigning old sessions from
paths or remotes. Their assignment state is `historical_unresolved`. The explicit
cutover function is prepared for ticket 16; no startup, migration, or capture
path invokes it. Tests exercise it in a rolled-back release transaction.
Historical candidate previews retain their recorded display metadata and do
not discover an automatic assignment from current filesystem contents.

Owner session inspection is available through `GET /v1/sessions/:sessionId`.
Another User cannot inspect the assignment or update its override. Repository
metadata grants no Workspace access and changes no existing Team snapshot.
See [ADR 0064](adr/0064-selected-repository-identity.md) for identity selection.

### Claude Code repository context

Live Claude Code transcript registration carries the shared selected-repository
observation from the transcript checkout. Projection reuses the Captured Session
and its recorded effective assignment. Neither subsequent records nor auxiliary
source components replace the assignment or resolve historical-unresolved state.
Hook signals and filesystem discovery converge through the same Transcript
Watcher and source registration; the watcher's own cwd never supplies the Project.

### Pi tool-call identifiers

Raw conversation ingestion preserves Pi tool-call identifiers that combine a
provider call ID and item ID with `|`. The compound form is accepted in
`metadata.toolCallId` only and remains subject to the 512-character limit.

### Pi repository context

New live Pi source registrations carry the shared repository observation resolved
from the authenticated transcript header's cwd. Later pages and resumed cursor
processing reuse the same logical Captured Session. Repository metadata does not
change source fingerprints, cursor identities, or the existing append-only and
rewrite-generation checks. Recorded assignments, User overrides, and historical
unresolved state remain authoritative across duplicate and delayed ingestion.

### Managed runtime registration ordering

Managed runtime capture resolves repository context before initial Session
registration, including managed Codex child threads. This ordering matters:
adding a repository observation only when the transcript journal arrives cannot
resolve a Session that was already created unresolved. Managed runtime bindings
supply the target checkout to the shared resolver. Transcript replay and recovery
reuse the recorded Session assignment; they do not rediscover identity for every
page or automatically repair historical Sessions.

### Historical repository provenance

Historical producers pass recorded source context through the same Session
registration boundary as live Capture. Follow [source-time attribution](source-time-attribution.md).
Koed preserves original observations and reliable native Git metadata.
A recorded working directory alone leaves the original Git Anchor and
exact Folder unresolved. Koed never substitutes the importer’s directory.

Desktop can later [infer an effective Git Anchor](adr/0070-inferred-git-anchors-for-unresolved-history.md)
for eligible imports. This requires evidence about the original Conversation,
the local checkout and a matching Project rule. It preserves the original
assignment. See [Grok Build Historical Import](#grok-build-historical-import)
for the checks on CLI and Desktop history.

Koed records the original assignment when it creates the Session. Re-import
and Projection reuse existing assignments and User overrides. Migration 0046's
`historical_unresolved` state remains authoritative through continued capture,
invalidation recovery, and re-import. Resetting a User override restores the
recorded automatic assignment or the migration's unresolved state.
