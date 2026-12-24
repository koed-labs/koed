# Durable Memory Answer Execution

Personal and Team `memory_answer` calls use one durable execution path.

## Evidence Delivery

`memory_answer` chooses what to include inline. The caller can open the
authorized Evidence Bundle on demand. The MCP Server accepts
`include_evidence` and `response_detail` from existing callers and uses the
same bounded delivery for those requests. The answer includes its task ID
and supporting source references. Use the answer and any inline evidence directly.
If the worker marks exact material as necessary and it fits, it is included
whole. Otherwise, `next_evidence_reads` identifies the selections to open
before acting. Keep the exact structured task ID in caller state. Use it
with up to eight `selections` in one `memory_answer_evidence` call; use the
returned pages and continue with any returned `next_evidence_reads`, retaining
any original selections beyond this batch. A single-source read still takes
`source` or `answer=true` and follows `next_offset`. Read the body, not merely
its size or metadata. If the selected sources do not contain necessary exact
material, ask a narrower Memory question instead of re-reading already delivered
evidence.
In Codex Code Mode, use `store` and `load` to pass the returned
`structuredContent.task_id` unchanged between calls. Blocking and collected
completions expose the task ID and any `next_evidence_reads` in
`structuredContent`. The answer and evidence bodies remain in the text
content and are not duplicated. With other AI Clients, keep the original
task ID using the client's own state where available.
Each read uses the normal task authorization and expiry checks and reads the
existing task. The Pi native extension and Desktop use their own presentation.

Both source listings report UTF-8 bytes and real token counts for each
supported local tokenizer encoding. Counts describe the serialized source,
not the enclosing tool call or the model's total input. Use only a count
whose encoding matches the intended model. The list does not assign an
OpenAI encoding to models whose tokenizer is unknown, including Haiku.

The worker searches and expands through the existing retrieval
pipeline. When a summary only names a requested artifact, the worker can
use a filename, symbol, or output label to look up its original captured
body in the same scope. This does not give the worker direct file access.
Initial results, search, and expansion include leading complete
sources when they fit; the remaining sources can be opened through bounded
observations. Scratch source handles are local to the worker request and cannot be used to open
arbitrary Memory. The worker may cite a record only after reading it. The
legacy cumulative prompt counter is telemetry for this path, not a stop rule;
wall time, operation, request storage and final persisted-result constraints
still apply. The worker uses conservative page sizing, shrinking pages when
Codex reports a small context window. This is not full context-headroom
negotiation or a guarantee against an external client's output limit.

## Execution Boundary

PostgreSQL stores acceptance, lease, cancellation, retry, result, and retention
state in `memory_answer_tasks`. For a Team Workspace request, the authoritative
Team backend holds that record. The `koed-server`-supervised Local AI Runtime
is the only task consumer and the only component allowed to invoke an AI Client
for Answer Synthesis. The MCP Server and the Pi extension own presentation only. Pi's
session-history receipts and the Codex Stop adapter's one-use receipts hold
delivery identity, never task results or a second execution queue.

Project-scoped Personal tasks resolve and pin repository context before acceptance.
The encrypted request retains the target root, selected identity, branch, and
resolution/provenance fields. Workers use that stored context across retries;
collection remains User-owned. Current assignment and source-access checks still
apply during recall. See [Personal repository recall](repository-recall.md).

Team Project tasks also pin resolved portable repository context before
acceptance. Unresolved and device-local targets fail with a Project-resolution
error. The stored context cannot change the selected Team Workspace or backend.
Team search and expansion match the Share Grant's repository snapshot, and
collection rechecks the original Workspace and Share Grant authority before
decrypting a completed answer. A revoked source therefore cannot remain
collectable merely because its answer finished earlier.

## Request Flow

1. An adapter forwards one validated `memory_answer` call and, when available,
   its host invocation identity to the loopback Local AI Runtime.
2. The runtime accepts an encrypted task through the authenticated API. For
   Personal Memory, this is the API of the User's backend. For a Team
   Workspace, this is the API of the authoritative Team backend. Admission
   locks the owner, enforces the configured durable backlog bound
   transactionally, and only then inserts the task. Repeating the same
   owner, origin, and invocation identity returns the existing task even when
   the queue is full.
3. The runtime scheduler claims due work with a lease and generation fence.
   Request decryption and validation complete in the claim transaction, so an
   unreadable request is never committed as running. Terminal transitions made
   while reconciling expired leases are returned to the runtime and published
   to attached waiters.
4. The selected Codex, Claude Code, or Pi driver performs synthesis. Provider
   stream activity and completed retrieval operations report progress; timer
   ticks and lease heartbeats do not.
5. Koed creates the final Memory Question with a task-derived idempotency key,
   then commits the encrypted terminal task result through the current fence.
6. An attached waiter receives the result immediately. A disconnected waiter
   can read current state and resubscribe without affecting execution.

The runtime reconciles the queue on a bounded interval. An AI Client can observe
one task through `memory_answer_result` using its receipt.

## Evidence Reference Lifetime

The default progressive worker sees a source list and inline evidence, and
can request additional pages. With `MEMORY_ANSWER_EVIDENCE_DELIVERY=direct`,
the Codex worker instead receives evidence in its initial prompt and in
search and expansion results. If a complete event window or LCM Summary
cannot fit, Koed supplies navigation metadata instead of a partial body.
The worker can use a more specific search or expansion, or report missing
support. This setting does not change the calling AI Client's delivery mode,
access checks or ability to inspect the final Evidence Bundle.

The worker can cite a source after it receives the complete inline body or
reads all its pages. The progressive worker can cite any source it finishes
reading, even when the direct delivery item limit is smaller than the source
list. Complete observations supply a stable `evidence_index`
for the current synthesis attempt. Later searches and expansions can add
sources without invalidating earlier references in that attempt. During a
validation retry, the worker must observe the source again before citing it.
Retired indexes are not reassigned. The worker should use the issued index
without adding source metadata. If only a full source identity is available,
the type, ID and chunk must identify exactly one observed source. Extra
metadata must agree, including visibility. A browsing selector is not a citation.

Reaching the search or expansion limit stops further retrieval. It does not
invalidate an answer already supported by inspected evidence. Missing required
support still means insufficient coverage; the deadline and final storage
limits still apply.

Koed keeps the source list for one Memory Answer request. Each read is scoped
to that request. Koed validates final selections against the observed indexes
and source identities, then saves the selected Evidence Bundle with the
Memory Answer. A separate Memory Answer retrieves its own authorized evidence.

## Personal Project Search Reuse

On `/v1/memory/search`, a Personal Project score scan can also prepare source
text for later retrieval stages. The caller sets `project_stage_budget` to an
integer from 1 to 6. The request must specify `score_scan`, a result limit of
at most 10 and no parent IDs. Fixed dates are valid; a rolling window such as
`recent_days` prevents reuse.

The optional `projectStages` response contains decrypted Personal Memory for
up to that many stages, with the same access rules and ranking as a separate
search. Without this option, the scan returns no prepared stages.

The worker reserves one pass per scan. Only the original question can use
the remaining budget to prepare results; search hints are fetched on demand.
The worker reuses a prepared stage only when its limit matches and semantic
retrieval completed. Otherwise it requests the stage separately. Scoped leaf
searches always use a separate request to validate access to the parent nodes.
Both delivery modes apply per-attempt citation validation.

For an `insufficient` answer, the worker must set `relevant_memory_found`
to true exactly when it selects partial evidence. A contradiction fails
validation and can trigger a retry within the remaining request budget.
Every citation must pass validation before publication.

## Queue And Failure Ownership

BullMQ and the generic local work queue are intentionally not used. Their
backend workers cannot own AI Client synthesis under ADR 0001. A dedicated
task record is also separate from Memory Questions, which remain final
user-facing history rather than queue records.

Accepted work survives adapter disconnection and runtime restart. An expired
lease can be claimed with a new generation; the old generation cannot
heartbeat or commit. A stop between final-question persistence and task
completion may repeat synthesis, but the deterministic question idempotency
key prevents duplicate history. Terminal task records expire after 24 hours;
Memory Question retention is independent.

Task request, result, and failure detail are envelope encrypted. Ordinary task
logs contain identifiers, state, attempts, fences, and bounded error codes but
never queries, answers, evidence, caller paths, or provider payloads.

Recall diagnostics record the elapsed time of the first retrieval pass and
each answer attempt. They also record the time that tools ran in each
attempt, with overlapping tool calls counted once. Attempt time includes
prompt preparation, AI Client work, and answer validation.

`KOED_LOCAL_AI_RUNTIME_MAX_ACTIVE_ANSWERS` is one shared execution limit across
durable Personal tasks, durable Team tasks, and blocking Desktop work. These
paths cannot each consume the full limit independently. `KOED_LOCAL_AI_RUNTIME_MAX_QUEUED_ANSWERS`
limits both the per-owner durable accepted backlog and the remaining bounded
in-process blocking queue. Durable lifecycle calls use the AI Client control
rate-limit policy rather than consuming the ordinary memory-write allowance.

## Cancellation And Time Limits

Closing an MCP or loopback request detaches only that waiter. Explicit task
cancellation records intent, aborts the exact in-process attempt, and fences a
late result.

- `MEMORY_ANSWER_NO_PROGRESS_TIMEOUT_MS` defaults to `300000`. Completed
  synthesis, search, and expand milestones reset this watchdog.
- `MEMORY_ANSWER_HARD_TIMEOUT_MS` defaults to `1800000` and bounds an attempt
  regardless of progress. The persisted `timeout_ms` AI Client assignment is
  the same hard provider-execution ceiling.
- The internal execution lease defaults to 60 seconds and is renewed every 15
  seconds. Heartbeats are serialized, and lease renewal is not progress.

The attempt controller records one first-wins termination reason for explicit
cancellation, shutdown, lease loss, no-progress expiry, hard timeout, or
execution failure. Personal eligibility is checked again immediately before
synthesis, so a routing change cannot execute a queued Personal task against a
Team Workspace.

The removed `MEMORY_ANSWER_TIMEOUT_MS` name has no compatibility alias.

## Evidence Selection And Budgets

### Complete Evidence Admission

Koed lists sources from initial retrieval, follow-up searches, and expansions.
It can include leading sources inline when their full bodies fit. The worker
uses `koed_memory.read_evidence` to open larger bodies and follows the returned
`next_offset` until it receives an `evidence_index`.

The initial prompt for each synthesis attempt is subject to
`MEMORY_ANSWER_MAX_PROMPT_TOKENS`. Evidence reads use a separate page limit.
One request can retain up to 2,000 source records and 16 MiB in memory, with
up to 120 evidence reads. The selected Evidence Bundle has its own evidence
item limit and a 240,000-byte limit for the serialized selected sources. If a
limit prevents the worker from reading required evidence, it reports an
insufficient answer and identifies what is missing.

The worker can still narrow an expansion to exact source identities returned
by an authorized node. Expansion validates each requested source against the
current allowed representation. For Team recall, selectors use the shared
source identity supplied by the Team Backend.

### Event Context

Personal Memory synthesis requests canonical event context by default. Embedding
chunks locate matches; the local worker receives the complete matched Memory
Event plus its immediate preceding and following events in the same authorised
Conversation. Neighbours use the existing `captured_at,id` order. Deleted,
ineligible or inaccessible neighbours are gaps, not permission to substitute a
more distant event. Project, Session, time, PDS-readiness and encryption
boundaries still apply. Team recall retains its separately authorised shared
representations; this does not grant access to personal neighbouring events.

LCM leaf and rollup hits remain summary evidence. They are not replaced by all
of their underlying events or admitted as one large raw-event window. The worker
can request source expansion separately when it needs the underlying detail.

Each event keeps its own source identity, actor and citation. Overlapping
windows are deduplicated. The worker receives a complete event inline or reads
its pages in order. Direct diagnostic searches can request event context with
`include_event_context: true`.

Adjacency is determined before eligibility checks: a directly adjacent row that
is excluded or inaccessible creates a gap, even when a more distant eligible
event exists. This conservative boundary avoids joining non-adjacent statements.
The order matches existing LCM compaction (`captured_at,id`); it is not a new
source-sequence chronology policy. Capture timestamps can be supplied by the
source rather than set to ingestion time; equal timestamps still use the event
ID, not source sequence, as the tie-breaker. Time filters retain the source event
time fallback. Reordering historical Conversations or changing timestamp
tie-breaking requires a separate compaction and sync compatibility decision.

## AI Client Delivery

Every route below uses the same durable task and the explicit submit-and-collect
contract described in
[asynchronous Memory Answer collection](async-memory-answer.md). None of them
exposes native MCP Tasks to the model, and none pushes a later message into an
idle Conversation.

The public MCP request can select `delivery_mode=blocking` or
`delivery_mode=non_blocking` per call. Omitted, `auto` and `blocking` wait for
the completed answer. Explicit `non_blocking` returns a task receipt promptly;
the model collects it with `memory_answer_result` and can cancel it with
`memory_answer_cancel`. This preference belongs to presentation and is removed
before the canonical execution request reaches the Local AI Runtime. Requested
mode does not change execution priority, authority, synthesis assignment,
capacity or the `response_detail` and `include_evidence` options. See
[choosing a mode](async-memory-answer.md#choosing-a-mode) and
[submit, collect and cancel](async-memory-answer.md#submit-collect-and-cancel).

- **Codex:** uses the ordinary MCP tools. Setup installs approval rules for
  submission, collection and cancellation, and replaces older Memory Answer
  Stop-hook delivery. The legacy `--deferred-recall` and `--blocking-recall`
  setup flags are accepted but deprecated; see
  [Codex integration](codex-integration.md#memory-answer-setup).
- **Claude Code:** uses the same ordinary MCP tools. The separate opt-in
  `setup claude --background-recall` option sets Claude's host backgrounding
  threshold for blocking MCP calls. It applies to every MCP Server, not only
  Koed, and is independent of Koed's explicit non-blocking mode.
- **Pi:** the extension exposes the same submit-and-collect interaction in
  every session type. The former `KOED_PI_MEMORY_ANSWER_MODE` setting no longer
  selects automatic follow-up delivery; see [Pi integration](pi-integration.md#recall).
- **ACP:** no ACP runtime is added. A future adapter can map its native task
  behavior to the same start, state, cancel, and terminal-event semantics after
  conformance testing.

AI Client capability snapshots still report host task notification and model
continuation as `unsupported` for Claude Code and `requires_bridge` for Codex
and Pi. Explicit collection does not depend on either capability.

## Team Workspace Execution

Team Workspace Memory Answer uses the same task repository, scheduler, local
synthesis worker, and delivery lifecycle as Personal Memory. Blocking and
deferred delivery change only how the adapter presents the result, not how the
task runs. Koed never creates a local Personal task for Team work.

An executor is the Local AI Runtime that runs synthesis for a task. A Team
request runs only when all of these conditions are true:

- The authoritative Team backend advertises version 2 of `memory.answerTasks`
  with Team support.
- The executor has Team execution authority.
- The Team Workspace, from `team_workspace_id` or the Project link, appears in
  authorized Workspace discovery for the selected backend.

An enrolled executor gets Team execution authority from the `--memory-answers`
enrollment permission and the Team read permission. For the enrollment steps,
see [manual control-plane commands](running-koed.md#manual-control-plane-commands).
A delegated executor needs the local-execution scope and the Team-read scope.
Personal API Tokens stay Personal-only.

If one of these conditions is false, the runtime rejects the request before
acceptance. Koed does not use blocking recall, Personal Memory, or evidence in
the main agent context instead. If the running Local AI Runtime does not support
Team tasks, the MCP Server returns an instruction to restart the runtime.

At acceptance, the Team backend freezes the authorized Share Grant boundary for
the task. Before decryption, lease renewal, completion, and result delivery,
the Team backend makes sure that the current User, membership, Workspace access,
and original grants are valid. New grants cannot expand the access of an
accepted task.

An executor claims a task to run it. By default, a claim takes only Personal
work. A Team claim needs an explicit scope selector. A Team-only executor cannot
claim Personal work.

The Team backend saves the final Memory Question in the same transaction as the
final task state. As a result, an attempt with an old generation cannot leave a
completed history record. For the decision, see the Personal and Team Execution
amendment in [ADR 0043](adr/0043-durable-memory-answer-execution.md) and
[ADR 0056](adr/0056-delegated-remote-mcp-and-headless-local-execution.md).

## Runtime Contract

The owner-authenticated loopback runtime exposes start, get, cancel, and an SSE
stream for one task. Start validates the public Memory Answer request before
eligibility checks. Explicit Personal Project and Folder targets are bound to
the authenticated owner and normalized before acceptance. Their versioned
selection stays in the encrypted task request; workers use the pinned execution
input and never rediscover a target from their directory. Legacy requests retain
their existing defaults. If a Team Workspace request has no authorized Team
task route, start rejects it before acceptance. A stream resolves ownership and
retention before sending success headers. It emits current state first, then monotonic
task versions and keepalive comments, and honors `Last-Event-ID`. Every event
and keepalive is backed by a fresh authorized read; expiry or revoked access
ends the stream. These endpoints are harness/runtime plumbing,
not public model tools. The API exposes owner-authorized accept, read, claim,
heartbeat, cancellation, terminal transition, and terminal-expiry operations.

See [ADR 0043](adr/0043-durable-memory-answer-execution.md) for the decision and
trade-offs.
