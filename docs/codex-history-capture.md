# Codex History Capture

The Transcript Watcher feeds legacy and paginated Codex histories into the same
canonical Conversation Item, Projection and Personal Memory pipeline. Changing
Codex's history format does not change Capture Policy, grant Team access, or
start a second retrieval pipeline.

Projection replay identities and source hashes are unique within a User's
visibility scope. Two Users can capture the same native history independently;
one User's rows do not suppress another's messages, tool events or Memory Events.

Team Conversation Source preparation preserves native protocol identifiers
while masking visible text. Completed `Reasoning` records are excluded from
shared source preparation, including their summary, to keep private model
reasoning out of that transport. Personal Memory can still use the supported
human-readable reasoning summary; the unmodified source remains private evidence.

## Persisted Messages

Legacy rollouts retain their existing decoding and identities. In paginated
rollouts, `event_msg:item_completed` is the durable timeline representation.
Its native thread, turn and item IDs identify messages and tool components.
Managed prompts still use their shared `client_id` when present. Raw Responses
records remain model-context evidence, not additional messages: native
migration can give completed messages different IDs from their Responses
snapshots.

The parser persists history mode and a subagent's own-history ordinal boundary
in its consumer checkpoint, together with approval-helper classification when
the native User Message establishes it. Historical import stores the same fields
and the last record ordinal with its own cursor, so a batch that starts after
the session header resumes in the same mode. A cursor written before these
fields were stored has no mode, and the rest of that source is imported as a
legacy history. Inherited rows below that boundary remain raw evidence. A
copied parent header in those rows describes the parent's physical rollout.
When a page resumes at that header, Koed keeps the child transcript's parser
state and continues from the saved cursor. Unknown completed-item types and
invalid required identities block canonical processing rather than silently
moving its cursor forward.

## Historical Selection

On first activation, automatic historical import selects eligible Codex Conversations
within the configured lookback and imports them newest first in pages of 50. A subagent thread belongs to the Conversation at the root of its
parent chain. It is imported right after that Conversation and does not take a
place on the page. A Conversation's activity is the latest activity of any of its
threads. A subagent whose parent thread is not a candidate counts as its own
Conversation.

When Koed resumes a saved import, it keeps the saved set of Conversations and
uses the recorded activity of their threads to set the order.

The watcher finishes its first discovery sweep before freezing the selection.
This lets Koed find parents and subagents whose transcripts predate the configured window but belong to a recently active Conversation. Live capture activates
after the sweep.

You can continue a Codex Conversation while Koed imports its history. If live
capture is active, Koed captures new records from the Conversation while it
imports the earlier records.

When Koed resumes an import, it uses the saved Conversation Source Journal if
it contains the full range. Koed skips the import if the journal's registered
cutoff comes after the saved selection. If Koed needs more records, it resumes
from the last saved record in the original transcript.
If the next record is incomplete, other AI Clients can import while Codex
waits for a complete record.
If Codex replaces the transcript during recovery, Koed checks the original
journal again. If that journal still lacks records from the saved range, Koed
keeps the records it saved and continues with the next Conversation.

If the API rejects a batch as too large, Koed retries with a smaller batch at a
boundary the parser has resolved. If the smallest batch is still too large,
Koed asks the API to import that range directly from the Conversation Source
Journal. When either path receives a known permanent rejection, such as an
invalid canonical identity, Koed logs the reason and skips that source.
Earlier imports and the original journal are preserved, and later Conversations
can still import. Koed retries temporary or unrecognized errors.

## Compressed Sources

The watcher discovers `.jsonl` and `.jsonl.zst` under configured source roots.
Managed reconciliation also reads compressed sources, including a compressed
sibling when Codex's saved plain path is no longer present. Historical import
keeps the native filename label when reading a temporary decoded source.
A regular plain sibling takes precedence over its compressed copy. Compressed
sources are decoded with Node's native Zstandard support into owner-private
temporary files under `KOED_HOME/state`; native source files are not modified.
Plain files are also read through private snapshots during asynchronous capture
and reconciliation. File identity and timestamps are checked around snapshot
creation so a source replacement cannot redirect a later read outside its
validated location.
The reader validates complete frame boundaries, limits the decompression window
to 64 MiB, limits source and decoded sizes to 512 MiB, and bounds its cache at
2 GiB and 1,024 entries. Readers without native Zstandard support report an unsupported-runtime
error for compressed input while retaining plain JSONL support.

Journal cursors refer to decoded JSONL bytes. Physical compressed-file offsets
from Capture Hook signals are not usable as decoded frontiers; durable terminal
records provide the boundary instead. Malformed, truncated or changed compressed
sources do not advance capture. Temporary decoded files are removed when the
reader stops normally. Active readers pin only the specific revision they are
consuming, so successive updates to one native file can evict its unused older
snapshots without stalling capture. Unused snapshots are
evicted when space is needed. Historical import re-materializes each batch from
the native source rather than retaining an evictable temporary filename. Each
batch rechecks root confinement and source identity before consuming the snapshot.
When the first records of a batch do not fit the batch limits, the importer
names their range in the Conversation Source Journal and the local API imports
them from the stored segment, including a pending assistant event together with
the record that resolves it. Records without a timestamp wait for the next dated
record even past the batch limits, so the importer reads on until one dates
them and commits them together. The parsing budget starts after the initial
journal read and pauses while the importer fetches further segments. The
importer attempts the first complete record and checks one shared deadline
before parsing further. If the deadline expires, it sends any resolved prefix
and leaves the cursor before the remaining records. When a response item the
parser still holds back supersedes an assistant event in
the range, the importer names that preference with the range, and the API
stores the event as the same observation an item batch would. Only if the API
cannot import the range is the source skipped.
On startup, bounded cleanup removes recognized owner-private cache directories
from dead processes. Live-process directories and unknown contents are left
alone. These permission checks are validated on Linux; Windows ACL behavior
requires separate platform validation.

## Current Source Selection

For paginated sources, the watcher asks Codex `thread/read` with
`includeTurns: false` which physical rollout currently belongs to the logical
thread. Older files retained after a native revert are not selected by filename
or modification time. The metadata connection uses the configured `CODEX_HOME`,
not the isolated home used for capability inspection. It reuses a connection
while active and closes an owned helper after idle time or watcher shutdown.
It does not start a thread, run a turn or call a model. Background paginated
migration is disabled for the helper connection.

The helper starts the Codex executable registered for `codex.default` in
`KOED_HOME/config/ai-client-instances.json`, the path that setup resolved. A
packaged Koed app started from Finder can therefore read history metadata when
Codex is not on its inherited `PATH`. Without a usable registration the helper
uses `MEMORY_CODEX_APP_SERVER_BINARY` or the Codex command name on `PATH`.

An unavailable helper, wrong home/identity or missing current file leaves
capture pending with a diagnostic. Metadata failures are bounded per Codex home
per scan, so one unavailable home does not suppress live capture from another.
A home-level metadata failure leaves the historical inventory open. The watcher
retries full discovery on a later poll before freezing or extending a window.
Already selected sources can rehydrate from a partial scan.

A metadata response line may be at most 1 MiB. Koed discards the rest of a
larger line without buffering it, up to 64 MiB, and keeps the connection open
for other threads in the same home. The one-turn summary page can carry inline
image data from the first User Message. Koed only checks that Codex resolves
that page and does not use its content. Koed accepts an oversized page after
receiving its terminating newline. If the helper exits or the request times
out before the newline, the metadata check fails. If a thread read exceeds
1 MiB, only that thread fails with `codex_history_response_oversized`. The thread
stays pending and retries with backoff, because the response does not shrink as the thread
grows. An oversized line that Koed cannot match to a pending request, such as a
notification or an error response, still closes the connection and fails the
home for that scan.

Koed does not read Codex's private SQLite schema directly. Configured roots in
the standard `sessions` or `archived_sessions` layout resolve to their own Codex
home and use a separate native metadata connection. At most eight owned
connections are retained. Secondary homes do not inherit the primary home's
`CODEX_SQLITE_HOME` override. Arbitrary copied-source directories cannot establish
a native home and remain pending rather than guessing a selected rollout.

Managed resume permits a changed rollout path only when native metadata
corroborates the selected file inside the configured Codex history directory.
The journal still verifies source identity and exact evidence before accepting
a rewritten generation; a matching logical thread ID alone is insufficient.

## Native Migration

A verified legacy-to-paginated rewrite creates a successor source generation.
The original signed journal and Captured Session are retained. Koed verifies
recognized native transformations against the exact previously journalled
evidence, including ordering, thread and turn IDs, timestamps and mapped fields.
It does not match conversations by approximate text similarity.

Both the journal admission boundary and the live processing frontier are mapped
into the rewritten source. History before the original admission boundary is
not added merely because Codex migrated the file. The rewritten admitted prefix
is preserved as evidence, but does not recreate old messages, Memory Events or
downstream work. Subsequent activity continues after the mapped frontier. The
successor identity binds the verified rewritten prefix; changed replay attempts
are rejected.

Once the verified prefix has been journalled, the successor persists a real
canonical checkpoint even when there is no new suffix. Parsing that prefix
reconstructs history mode, ordinal boundaries and approval-helper classification;
an inherited approval-helper flag also survives native revert. This checkpoint
does not recreate old semantic items. It supplies the state needed for future
messages and another generation transition. The watcher replaces a file's old
in-memory observation with the successor; retained signed evidence is unchanged.

Origin and receiver share a 64 MiB aggregate immutable proof limit, counting
unique predecessor/ancestor evidence and the verified skipped rewrite prefix.
Later appended messages do not consume this proof budget. Each native input is
also separately bounded at 64 MiB for parsing. Unsupported or oversized proofs
remain pending rather than publishing a transition that the receiver cannot verify.
Automatic verification supports text messages,
image/audio attachments with their original ordering and detail, reasoning,
command/MCP/dynamic tool completions, patch results, web search, compaction,
review-mode, image-generation and subagent-activity conversions. Supported
legacy path, context and rate-limit normalization is verified against the same
source evidence; unknown native transformations remain blocked.
Synthesized implicit turns require complete originally admitted history,
including its header; headerless admission still requires an exact explicit
turn anchor. Canonical hook fragments require a retained native response ID.
Rollback verification supports a bounded event-only, explicit-turn subset with
complete admitted history. Rollbacks involving Responses boundary pairing,
compaction, retained context, inter-agent communication or overlapping turns,
id-less or noncanonical hooks, unclosed explicit turns and other unproven
mappings remain blocked. A pending old canonical cursor must catch up before a
rewrite transition.

A native revert can create a successor generation without deleting retained
Memory. Its `history_base` must resolve to an admitted physical rollout, and its
decoded byte and ordinal cutoff must agree with an exact boundary in retained
signed evidence. Native normalization can refer to an older physical rollout:
verification follows previously admitted generation closures and fork linkage,
not arbitrary files found beside the source. Ancestry proof is bounded at 32
generations, 64 MiB of evidence and 4,096 segment pages. A normalized physical
reference may skip an immediate logical fork parent, but its admitted logical
ancestry must still prove the inherited range. A subagent parent relationship
also requires an explicit retained physical reference and an unchanged
own-history fence; a parent ID alone is not enough. The new header is
retained as evidence; new activity is captured after it. Cutoffs outside the
retained admitted range, changed logical metadata and missing ancestry evidence
remain blocked rather than importing previously unauthorized history.
Replacement-recorder timestamps and CLI versions may change during revert;
they must remain valid metadata and do not replace the logical identity or
exact predecessor-cutoff proof.

## Replication

Paginated source generations use `codex-transcript-v2`; legacy sources retain
`codex-transcript-v1`. The versioned v2 source descriptor includes only the
native thread identity, history mode, thread kind and optional own-history
boundary needed to start parsing admitted bytes without a header. Existing v1
descriptors and signed segment formats are unchanged. A receiver that does not
support v2 must reject it rather than acknowledge incomplete processing.

Hosted and peer materialization preserve native item identity even when the
local Captured Session has a different external identifier. Native thread
identity is bound separately from the logical source generation identifier;
an established binding cannot be changed by a conflicting replay. Before skipping a
migrated prefix, the receiving worker requires the signed predecessor to be
completely materialized and verifies the same native transformation locally.
Missing predecessors remain pending; altered or unproven evidence does not
advance the consumer cursor. Personal Device Sync cryptographic membership/key
epochs are independent and are not reset by native history migration.
Native revert successors require the same physical-rollout and exact cutoff
proof on the receiving device before their header frontier is skipped.
