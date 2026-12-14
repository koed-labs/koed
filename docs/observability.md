# Observability

## Recall activity

Desktop's Recall activity page shows recorded final Personal Memory Answers from
AI Clients, including direct Local AI Runtime callers. It is not an inventory of
all MCP traffic. Desktop Ask and Team-bound questions are excluded. Retained Team
authority continues to exclude a question after its Workspace is deleted.

New final answers also retain a versioned, allowlisted metadata object alongside
the encrypted question content. It contains the Memory-found result, descriptive
calling AI Client name/version when supplied, and measured task timing when
available. No historical backfill is performed. Missing metadata stays unknown.
MCP adapters forward bounded client information; the Local AI Runtime and API
own persistence. The stdio adapter reads caller identity from the connection's
`initialize` handshake for legacy MCP clients, or from each request's envelope
for modern clients. Modern requests never inherit a prior request's identity.
Client information is self-reported description, never authority
or a stable installation identity. It may differ from the synthesis worker.
Because this metadata is stored outside encrypted question content, the caller
name and version are reduced to ASCII letters, digits, spaces and `._+/@()-`
before persistence. The API rejects other caller text.

This metadata is validated in one place when it is read: the SQL in
`recall-activity-query.ts`. Filters, totals and timelines use those expressions,
and each displayed row is built from the same expressions' output, with no
second check in application code. A question therefore cannot display one value
and count as another. The rule is:

- Only version 1 metadata is read. A later version is unknown in every field.
- Each field is then read on its own. A missing or wrongly shaped value makes
  that field unknown and leaves the others readable.
- A result is read only for an answered question.
- A caller name or version must be 1 to 128 or 1 to 64 of the characters above,
  with no leading or trailing space. An unreadable name makes the caller unknown;
  an unreadable version leaves the name.
- A duration is read only as a whole number of milliseconds up to seven days
  that equals the difference between its two UTC millisecond timestamps.

An unknown field counts as unknown in totals and matches the unknown result or
unknown caller filter; an unknown duration is outside every duration filter and
the median. Stored text can make a field unknown but cannot fail a page or an
overview. Caller text recorded before the character rule, such as `Codex: App`,
reads as an unknown caller.

Found percentage is `found / (found + not_found)`. Partial evidence, pending
summaries, unknown results and recorded errors do not enter that denominator.
An empty denominator is unavailable. Result filters and timeline breakdowns use
the persisted allowlisted value, without decrypting history. Opening an older
question can still reveal its encrypted historical result, without changing its
aggregate classification.

Duration is the server's task acceptance time (`created_at`) through fenced
completion (`completed_at`), retained before transient task cleanup. It includes
initial queueing, all retries/backoff and final persistence up to the completion
boundary. It is not client request latency or pure worker execution time. The
median is calculated over individual known durations in the selected range.
Blocking calls without those task boundaries and tasks without a final question
do not acquire inferred durations. Incoming question metadata cannot supply
timing; only the task repository stamps it. Date, result, caller and duration
filters apply before pagination and share the same scope with the overview.

The page reads existing PostgreSQL question and token records without an API
cache, rollup table, or background backfill. Counts represent distinct recorded
questions, not submissions, attempts, or a complete failure rate. Recorded errors
are not recall misses. Question dates use final record creation time; token dates
use usage observation time. Neither is request latency. The selected display
timezone determines chart buckets, with half-open query ranges.

Desktop presents a summary above independently scrolling recorded activity and
a Recall-over-time chart. The default range is seven local calendar days. Today
uses hourly server buckets (23 or 25 on daylight-saving transition days), seven
days uses daily buckets, and thirty days groups daily server totals into ten
three-day intervals. Custom ranges retain bounded day/week/month aggregation.
Chart totals cover the entire filtered range, independently of the displayed
50-row page. The question search is labelled as page-only and does not change
aggregate metrics or decrypt additional history. About outcomes explains the
outcome labels. Provider usage remains available in each answer's detail view.

Only explicitly linked usage contributes to list totals and charts. Most older
durable-task history has no question link and remains unknown. Opening one
authorized question may match its decrypted worker job to same-owner historical
usage. That bounded read never persists a link or changes aggregate totals, and
cannot discover earlier task retries. Unknown usage is not zero; cumulative
snapshots and replayed observations are excluded from spending totals. Cached
input and reasoning output are subsets, not additions to total tokens.

Question-change events refresh the active view in coalesced batches. Each batch
re-reads the list. The overview aggregates the whole selected range, so change
events refresh it at most once every ten seconds, followed by one catch-up read;
a manual refresh always reads it. A failed overview read stays reported until a
later overview read succeeds; a list-only refresh does not clear it. A visible fallback runs at most once a minute,
backs off after failures, and stops while hidden. Refresh checks IDs, update timestamps, and usage before decrypting only
changed question text. Desktop retains only the active page in memory, with no
disk cache. Project and AI Client filter choices come from all eligible activity
in the selected date range, independent of the page and active filters. Calendar
presets update at local midnight, on return to the window, and on manual refresh.
Custom date ranges remain fixed. Account/backend changes and authorization loss clear retained data.

The API writes structured JSON through Fastify/Pino with
`schema_version: "api_log_v1"` and `service: "koed-api"`. Worker services use
structured Pino events. The implementation does not expose collaboration
Prometheus counters; operate the launch from `/ops/status`, `/v1/capabilities`,
durable audit rows, and exact `event.name` log queries. Do not invent or alert on
metric names that are not emitted.

Memory Answer task lifecycle logs contain task identity, state, attempt, fence,
and bounded error code only. Query, answer, evidence, caller path, and provider
payload remain encrypted content and must not be logged. Local Runtime `/ready`
reports the active task count.

A local reference measurement on an Apple M2 with 16 GB RAM and PostgreSQL 17.10
used 10,000 encrypted recalls, one million capture-usage rows, four owners,
multiple attempts, legacy gaps, and separate Desktop Ask/Team exclusions. Across
20 warm samples, the 50-row list including text decryption measured 18 ms p95;
the 90-day overview measured 52 ms p95. First reads after a PostgreSQL restart
were 33 ms and 63 ms respectively; the OS filesystem cache was not flushed.
A final warm pass with result/caller/duration metadata measured 17 ms list and
48 ms overview p95 over another 20 samples; caches were already warm in that pass.
These are local fixture results, not production latency guarantees.
They predate the expected-attempt coverage checks and range-wide filter choices.

The first token overview exceeded five seconds because casting question IDs to
text caused repeated full question scans. Keeping the question primary key as
UUID and validating/casting the typed source reference removed those scans.
Preserve the indexed question type in this broad join.

That four-owner fixture did not show a second cost. Without an owner/time index
on usage, the token overview scanned every owner's source references, whatever
the selected range. With 300 owners, 300,000 recalls, 1.6 million usage rows and
2.2 million source references, 7-day and 90-day overviews each took about 600 ms.
The partial index `workflow_token_usage_recall_owner_observed_idx` on
`(owner_user_id, observed_at)` for `mcp_memory_answer` usage lets the query start
from one owner's usage in the range; the same overviews then took 2 ms and 5 ms.
Keep the usage predicates on `owner_user_id`, `observed_at` and `workflow_type`
so this index stays usable. A 50-row list reads its question text in one
encrypted-payload query, not one query per row.

## Safe Request Logs

Request logs contain request ID, method, path without query values, route,
sorted query keys, optional W3C trace IDs, socket metadata, and rounded
`http.duration_ms`. Authenticated logs may contain `auth.kind` and
`actor.user_id`.

Logs and retained evidence must not contain emails, Memory or chat content,
prompts, search text, request/response bodies, cookies, API/device credentials,
token prefixes, passwords, connection strings, encryption/key material, raw
headers, remote package manifests/bytes, vectors, or raw graph payloads.
Unexpected errors retain Pino's error object for restricted debugging, but raw
traces must not be copied into public release evidence. Validation failures
record issue code/path, never rejected values.

## Implemented Signals

General API events include:

- `http.request.failed`
- `api.listen.failed`
- `job.enqueue.unavailable`
- `job.enqueue.failed`
- `graph.cache.invalidate_failed`
- `graph_stream.notification.parse_failed`
- `graph_stream.listener.failed`
- `graph_stream.listener.start_failed`
- `sync.outbox.failed`
- `sync.inbox.failed`
- `sync.service.failed`
- `worker.historical_import.admission`
- `worker.raw_projection.catchup.completed`

Historical-import events include only admission state/reason and aggregate
raw-ingested, projected, embedding-eligible, embedded, semantic-ready,
LCM-complete, pending, scanned, and byte counters. Source status also exposes
registration frontier plus independent historical/live cursor offsets and
bounded prefix sentinel hashes, never transcript records. `/ops/status` reports matching
`historicalImport` counters with `diagnosticOnly: true`. Historical backlog,
missing historical telemetry, or a paused historical batch must not change
`/ready` or readiness state.

Transcript Watcher writes a local aggregate status snapshot under
`KOED_HOME/status` containing lifecycle state and timestamps plus scan, file,
source, batch, record, and advanced-byte counters and one sanitized error code.
`koed status --json` and `doctor --json` separately report only whether
the watcher is enabled and whether its supervised process is recorded/running.
Watcher status is diagnostic-only: disabled, missing, stale, or failed watcher
status never changes API `/ready`, overall readiness, or doctor success. Hook
wake and matched boundary files contain only a version and timestamp under
hashed routing identities. They are not evidence of ingestion success.

Logs, status, metrics, wake hints, and support output must not include transcript
content, Memory content, raw payloads, transcript or local source paths, API
Tokens, credential values, Memory Question text, or request payloads. Watcher
failures log only bounded error codes; path and record details remain local data,
not operational telemetry.

Implemented Team Worker events are:

- `sync.outbox.failed`, `sync.inbox.failed`, `sync.service.failed`
- `collaboration.replay_history.pruned`
- `collaboration.replay_history.prune_failed`
- `retention.purge.attempt_started`
- `retention.purge.completed`
- `retention.purge.awaiting_completion`
- `retention.purge.retry_scheduled`
- `retention.purge.terminal_failure`
- `retention.purge.loop_failed`

PDS relay capability liveness requires both configured Authority signer and a
successful relay repository status query. `/ops/status` reports implemented,
bounded-cardinality relay metrics: uploading/committed/expired transport counts,
active ciphertext-byte total, pending-recipient count, oldest pending ACK lag,
group quota usage/limit, and uploading/expired retry classes. It does not report
per-origin cursor state. Audit stores transition kind, opaque group/head, actor
key id, outcome, and timestamp. Relay logs/metrics/audit exclude Memory, raw
source IDs, fingerprints, Project aliases, keys, recovery-kit data, signatures,
nonces, ciphertext, credentials, browser identity, and signed record bodies.
PDS request logs use relay route templates/category only; they omit concrete
route IDs and query keys. Local materialization status reports only bounded
outbox/inbox/replica state counts and secure-worker heartbeat readiness. It does
not expose per-origin high-water marks, source fingerprints, package IDs,
closure hashes, paths, retained ciphertext, keys, or source content. Conflict
quarantine is a redacted state, never an automatic winner selection. Lifecycle metrics add only tombstone ledger count, pending snapshot ACK count, oldest tombstone ACK lag, deletion-floor count, restore rollback rejections, and conflict-resolution state counts. They never expose floor tokens, logical IDs, candidate hashes, package IDs, source fingerprints, or signed records. See [Personal Device Sync Protocol V1](personal-device-sync-protocol.md).

Cross-Identity Sync failure logs expose only queue side, bounded attempt, and
redacted error class. Replay-prune logs expose deleted counts or error class.
Retention logs expose content-free purge job/attempt IDs, artifact kind/count,
reason, and error class.

`GET /ops/status` requires an Operator session. Its `crossIdentitySync`
component is `degraded` when any outbox, inbox, or relationship failed count is
nonzero and `error` when status cannot be read. Details include the implemented
queue depth/age, retry and relationship-state counts, recent byte/record
throughput, source/target record lag, and worker heartbeat state. The endpoint
also reports API, database/migrations/pgvector, Redis, embedding, queue, backup,
and other configured component status. `GET /v1/capabilities` exposes
`teamCollaborationEnabled` and availability for Team Workspaces, collaboration,
Share Grants, Cross-Identity Sync, and enrollment.

Durable `audit_events` are the source for authorization and lifecycle history.
Current collaboration-related action names include:

`koed personal-sync status --json`, `credential status`, `key-epoch
status`, and `replica status` use same redaction boundary. They show only
policy, epoch, device lifecycle, freshness, processing, failure, conflict,
revocation, and tombstone counters. They never show secret-provider references,
private keys, recovery bytes/passwords, Team authority, API Tokens, paths,
vectors, package bytes, or plaintext.

Current durable audit action names include:

- `cross_identity_sync.relationship.created`
- `cross_identity_sync.upload.committed`
- `cross_identity_sync.processing.completed`
- `cross_identity_sync.processing.failed`
- `cross_identity_sync.transport.failed`
- `cross_identity_sync.relationship.revoked`
- `cross_identity_sync.relationship.remote_revoked`
- `cross_identity_sync.relationship.retry_requested`

Query other Team/high-risk action names by the exact action written by the
tested route; do not infer success from an HTTP request log alone.

## Post-Deploy Queries

Run these against the deployment log store using its JSON-field syntax. The
examples are logical predicates, not a claim about a specific log vendor:

```text
event.name IN (
  "sync.outbox.failed", "sync.inbox.failed", "sync.service.failed",
  "collaboration.replay_history.prune_failed",
  "retention.purge.retry_scheduled", "retention.purge.terminal_failure",
  "retention.purge.loop_failed"
)

request.path STARTS_WITH "/v1/collaboration" AND http.status_code >= 500
request.path STARTS_WITH "/v1/shared-memory" AND http.status_code >= 500
request.path STARTS_WITH "/v1/cross-identity-sync" AND http.status_code >= 500
request.path STARTS_WITH "/v1/high-risk" AND http.status_code >= 500
auth.kind = "api_token" AND request.path MATCHES_TEAM_ROUTE
```

The last query is investigative: Team requests authenticated as `api_token`
must be denied and must have no corresponding successful durable Team action.
Correlate by request ID and content-free audit identifiers. Also sample:

```bash
curl -fsS -H 'Cookie: <Operator session cookie>' https://<api>/ops/status
curl -fsS https://<api>/v1/capabilities
```

Do not paste either secret or unredacted output into evidence.

## Launch Thresholds

Manually test the post-enable path through one successful Cross-Identity Sync
cycle. Record redacted `/ops/status` samples before enable, after enable, and
after the sync cycle.

Immediately set `KOED_TEAM_COLLABORATION_ENABLED=false` on every API and Worker
and restart them when any of these occurs:

- unauthorized Team content, API Token Team success, or a successful altered,
  stale, reused, wrong-device, wrong-backend, or wrong-Team Action Grant;
- ciphertext/key/provider failure, Personal-to-Team scope leak, replay gap,
  acknowledged event loss, or revoked/disabled content exposure;
- any `retention.purge.terminal_failure`;
- `/ops/status.components.crossIdentitySync.status` is `error`, or is
  `degraded` because a failed outbox, inbox, or relationship count is nonzero;
- any migration, backup verification, or restore-smoke failure.

Keep the switch off and forward-fix when `sync.service.failed`,
`collaboration.replay_history.prune_failed`, `retention.purge.loop_failed`, or
`retention.purge.retry_scheduled` repeats in two consecutive five-minute samples,
or when queue depth/oldest age, source/target lag, or heartbeat state worsens in
two consecutive samples. These are trend triggers because the implementation
exposes status values but no universal numeric service-level threshold.

A single recovered retry is recorded but does not fail launch when the next
sample is healthy, no terminal event occurred, and the full sync cycle
completes. Any Team 5xx during the manual flow blocks signoff until explained,
fixed, and rerun. Normal traffic percentage/error-rate thresholds require an
external request-log aggregator and an established baseline; Koed does not
currently emit that metric itself.

## MCP Server and Local AI Runtime

MCP Server and Local AI Runtime logs use `schema_version: "mcp_log_v1"`.
`MEMORY_LOG_LEVEL` sets the level. Log metadata is bounded and redacts content
keys such as queries, answers, results, requests, responses and tokens. Error
objects keep only their class name, numeric status fields, allowlisted system
codes such as `ECONNREFUSED`, and one level of cause. They never include the
exception message or stack.

For local debugging, `KOED_LOG_ERROR_DETAIL=1` adds bounded error messages and
stacks. Those can contain Memory content, provider responses or credentials.
Keep the setting off by default, and do not share logs written with it.

## Embedding Service

Embedding logs use `schema_version: "embedding_service_log_v1"` and
`service: "koed-embedding-service"`. `EMBEDDING_LOG_LEVEL` maps to service-local
`LOG_LEVEL`. Info covers model lifecycle and completion/failure; debug
adds scheduler, chunk/token, batch, fallback, and score counts. Input/query
text, chunks, vectors, credentials, headers, cookies, bodies, and raw traces are
prohibited.

### Embedding Capacity Metrics

Embedding capacity follows
[ADR 0027](adr/0027-embedding-capacity-telemetry.md). `GET /ops/status` is the
redacted human-Operator snapshot. `GET /internal/metrics` is the private
OpenMetrics-compatible machine surface and is disabled unless a dedicated
monitoring bearer credential is configured. Health and readiness remain coarse
and never calculate capacity or initiate calibration.

The surface must also be excluded from the public reverse proxy. The server
Compose `public-gateway-test` profile is the deployment-boundary check: normal
routes pass while `/internal/*` returns `404`, even with the monitoring token.
Capacity profiles are scoped per equivalent worker pool and aggregate without
using pool or tenant identifiers as metric labels. Until calibration succeeds,
the Operator snapshot may show the documented 5-token/second conservative ETA,
but historical admission remains closed.

The machine surface uses low-cardinality queue, source-class, model, and outcome
labels only. It exposes Memory Event arrival, embedding completion, chunk and
measured-token counters, retry/failure counters, queue state, backlog age,
pending token cost, duration summaries, calibrated capacity, and drain-range
gauges. Tenant, Team, User, Project, Captured Session, source-row, prompt, path,
Memory text, and vector values are forbidden as metric labels or values.

The rolling Operator snapshot separates Memory Event arrivals from completed
Memory Event, Memory Node, and message embeddings. Worker-owned LCM compaction
admission is reported separately and is excluded from the generic embedding
completion rate. It does not prove AI-client-backed LCM Summary synthesis, which
belongs to the `koed-server`-supervised Local AI Runtime, or downstream Memory
Node embedding readiness. Arrival counters come from canonical Memory Event
rows, while completed work uses durable telemetry buckets. Rolling rates use complete minute buckets;
active capacity excludes worker pools whose profile heartbeat has expired.

Attach only the content-safe summary required by the structured release record
in [Collaboration Launch Validation](collaboration-launch-validation.md).

### Accepted scope and execution details

Recall activity displays the selection accepted for each recorded Memory Answer.
A selection can contain several named Projects even when `project_id` is null.
Project badges identify the accepted set, not the Projects that contributed
selected evidence. Moving or excluding a Conversation does not rewrite that set.
Names resolve only against the owning User's active Projects; a deleted or
unavailable Project keeps its identity and displays an unavailable label. Exact
Folder, repository, Global and Conversation selections remain distinct. The
calling Conversation used to resolve a Project union is not a Conversation filter.

The complete selection remains in encrypted retrieval metadata. `recall_scope`
is an identity-only query projection, extending the existing `project_id` metadata
boundary to a set of Project identifiers and a scope kind/provenance. It contains
no names, paths, calling Conversation, query, evidence, or worker content. Final
Personal MCP history writes it in the same transaction as the encrypted record.
Existing history is projected once from its retained encrypted retrieval
metadata, in batches of 100 and at most 500 records per activity overview or list
read, resuming where the previous read stopped. Concurrent reads by the same User
share one pass, a fully projected history is not scanned again, and detail reads
never run the repair. A record still pending reads with a null scope and legacy
Project filtering. This repair does not read answer, evidence or worker payloads,
and never reconstructs current membership. A record that cannot be projected
never fails an activity read. Failed decryption, or a
missing encryption provider, leaves that record pending for a later read. An
invalidated payload or a selection that fails owner authorization is recorded as
an unknown, unavailable scope that keeps only its legacy Project identity.
Historical records with no selection retain their legacy identity or an unknown
scope; no missing or unreadable selection becomes Global.

List and overview responses report `projectScopeStatus`: `complete`, `updating`,
or `unavailable`. Until it is complete, Project-filtered rows, totals and choices
can omit historical answers. Desktop marks those results as incomplete and hides
their aggregate totals and chart. It also disables older-page navigation until
Project history is complete. Unfiltered totals remain valid. While history is
updating, the visible page refreshes every two seconds to continue bounded repair.
Hidden pages pause polling. Unavailable history uses normal polling, and repair
retries pending records after ten minutes. A record indexed with an unavailable
scope keeps the status `unavailable`, including after a restart, and is not
retried. A failed repair never reports complete coverage.

Project filters use indexed set containment on the accepted identities, before
pagination. Each question remains one row, including its linked usage, even when
several selected Projects overlap. Filter choices cover the whole selected date
range independently of active filters. Question charts use recorded time; token
totals use usage observation time. The overview no longer computes or returns the
unused `tokenTimeline` series. Ordinary overview reads require
no content decryption after the scope projection exists.

Project and Conversation pages use `POST /v1/personal/conversations/recall` for
owner-scoped inspection of up to 50 Captured Sessions. Coverage counts distinct
visible user and assistant messages linked to a current searchable Memory
Event or completed LCM Summary, including indexed legacy messages. The
computed freshness reflects the latest searchable source timestamp. Capture
may be newer because of policy or pending work. Counts describe indexed
evidence for the active local embedding model, and the endpoint reports when
that model cannot be verified. The same endpoint can return a bounded page of
Memory Events and completed LCM Summaries with captured source links. Callers
that request this evidence can include a specific eligible item within the page
limit.
Desktop can also request search-index coverage for up to 250 exact transcript
message IDs in a single Conversation. This uses the same evidence links as the
aggregate counts and does not depend on the timeline evidence page. Coverage
omits IDs outside the authorized Conversation messages and is unavailable
when the active index or the Session cannot be verified for Recall.
For these exact-message requests, Koed also counts currently uncovered
captured messages linked to eligible Memory Events with undispatched
projection work or a pending or active local embedding job. The count covers
the whole Conversation. Its timing describes those messages relative to the
available captured messages. Project row requests omit this processing detail.
The Project heading uses a separate aggregate request for the same Recall
coverage and processing signals. Desktop supplies the representative Captured
Session IDs for every Conversation in the list, including rows below the fold.
The server verifies ownership and current Project membership for each ID.
It returns counts without loading Conversation snippets or decrypting Memory
Questions. It describes queued Conversations as recent or older based on
their latest capture times relative to fully recallable Conversations.
PostgreSQL bounds the coverage read to eight seconds so a read cannot keep
occupying the connection after Desktop has moved on.

The read attaches up to ten recent Memory Questions per Conversation, from
the owner's latest 500 eligible Personal Project-union questions. It opens
the retained encrypted selection and matches its caller Session UUID to an
authorized requested Session. This leaves the calling Conversation out of the
plaintext scope index and preserves the original attribution when Project
membership changes. A Session selected as a search target and a Conversation
cited in evidence do not identify the caller. The Question ID opens the
existing Recall activity detail.

The Local AI Runtime emits a bounded `activityExecution` snapshot inside encrypted
retrieval metadata. The activity API validates and projects it; Desktop does not
parse traces, estimate token costs or reconstruct admission policy. Each snapshot
covers one worker execution, including its synthesis/validation retries. A durable
task retry starts another execution; the final question retains its last execution,
while Provider usage can include linked usage from earlier task attempts.

- **Evidence working set** is the last helper-visible working-set estimate. It is
  not cumulative across searches or retries.
- **Final Evidence Bundle** is the selected support's token cost with its full
  reference metadata, recorded after final selection. It can differ from the
  working set. Failed executions without a final selection leave this unknown.
- **Cumulative prompt** is the runtime's cumulative prompt/observation estimate
  across attempts in that execution. It is not provider usage or billing.
- Searches, expansions and attempts use the same ledger and effective limits.
  Configured limits, remaining allowances and exhaustion stay attached to that
  execution. Changing today's settings does not change historical measurements.

Source delivery operations are recorded in order after prompt admission. Counts
refer to each operation, not unique sources across operations; repeated delivery
and a parent summary with expanded children are not independent corroboration.
A targeted recovery keeps the earlier omission and records the later delivery.
Reasons distinguish candidate/item/evidence-token limits, prompt-token limits and
room reserved for recovery. Diagnostics contain only counts, attempt numbers,
bounded reasons and recovery/failure flags, not omitted source bodies or selectors.
They grant no new source access. At most 100 operations are retained, with an
explicit truncation flag; the final selected count is separate from display limits.

The detail dialog separates Answer, Recall details, Caller details and Provider
usage. Caller details shows the AI Client and version, Conversation ID, record
ID, and recorded date and time. These four rows precede the full question, which
Users can copy without losing paragraph breaks. The header shows at most 120
characters in a fixed two-line area. The header and tabs stay visible while each
tab's content scrolls. If a historical question exceeds the retained display
limit, Caller details labels it as a recorded portion instead of a full question.

Missing historical measurements are unknown, not zero or current defaults. Historical
version-two traces can supply effective limits, prompt consumption and counters,
but their ambiguous evidence counter is not relabelled as either new evidence
measurement. Pre-admission hit counts are not relabelled as delivered sources.
Shortening an Evidence Bundle for Desktop display does not change runtime counts.
