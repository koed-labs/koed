# Team Conversation Source Sharing

## Purpose

Conversation Source Access lets the owner of a Team-shared Captured Session
separately expose sanitized, verified source records to currently authorized
members of the same Team and Workspace. The exact Conversation Source Journal
remains unchanged and owner-only. Source access supports read-only inspection,
live observation, and explicit fork-snapshot export, and remains separate from
the cumulative Memory Event, LCM leaf, and LCM rollup fidelity ceiling.

## Owner Operations

The owner first creates a normal Captured Session Share Grant. Source access is
then enabled with:

- `PUT /v1/shared-memory/share-grants/:shareGrantId/transcript-access`
- `POST /v1/shared-memory/share-grants/:shareGrantId/transcript-access/revoke`

The enable request chooses `snapshot` or `continuous`, carries an optimistic
version and mutation ID, and requires a fresh browser session or an exact
one-use Action Grant. A snapshot pins the current committed segment frontier.
Continuous mode follows later verified source generations with the same
logical source identity. Revocation takes effect independently of semantic
sharing.

On the device that signed Antigravity App or CLI Capture, the same owner action
can prepare an active live source once Koed has processed its verified
completed turn. Koed signs and closes that committed frontier in the same
transaction as the grant. It does not capture more bytes or close the native
Conversation. The next captured turn can resume under a linked generation.
Koed cannot prepare a new frontier from unfinished Capture, from a mixed
Historical Import and live generation, or without the origin signing key.
Already finalized eligible sources can still be shared up to their last
verified, consumed completed turn. Separately imported Antigravity history stays
Personal and is not included or required for publishing the live source.

## Member Reads

Authorized Team members use:

- `GET /v1/shared-memory/share-grants/:shareGrantId/transcript/manifest`
- `GET /v1/shared-memory/share-grants/:shareGrantId/transcript/segments/:segmentId`
- `GET /v1/shared-memory/share-grants/:shareGrantId/transcript/stream`
- `POST /v1/shared-memory/share-grants/:shareGrantId/transcript/fork-snapshot`

The manifest contains bounded structural metadata and segment descriptors. The
segment route returns one verified, decrypted, sanitized NDJSON Conversation
Source Artifact segment with `no-store` caching. The SSE stream carries
`ready`, segment-availability, generation-change, and access-loss events, not
source plaintext. Clients fetch new sanitized segments through the segment
route.

Fork snapshots require a fresh browser session and return a bounded verified,
sanitized NDJSON snapshot through a completed turn. Send
`expectedSanitizedArtifactId` from the authorized manifest's `artifact.id` to
pin the exact publication without needing a raw source generation ID. If an
update has replaced that publication, refresh the manifest before exporting.
Parent session, sanitized source generation, frontier, and digest are returned
as response headers. The
caller is responsible for asking its AI Client to create a new Conversation
from that snapshot. A fork snapshot cannot recover the owner's original values.

For Antigravity App and CLI artifacts, the filter builds
`antigravity_sanitized_ndjson` from explicit user messages and visible model
replies. It classifies each message's text. It does not copy native tools,
hidden reasoning, system messages, or the harness's request metadata into the
derivative. The Worker verifies the exact bytes of a signed Antigravity Stop
range before writing a contentless completion marker. An existing continuous
grant can publish completed turns from a linked, active live-only generation
without closing it. The origin backend waits for its canonical consumer, and
a hosted Personal replica waits for its remote processing consumer. An
unfinished or unprocessed tail cannot move the published frontier. The marker
contains no raw bytes, native metadata, or range digest. Fork export still
requires a finalized, complete generation starting at byte and line zero and
ending at that verified marker.
Without a verified completed turn, an Antigravity source cannot be published
or read through a Team transcript grant. Finalizing a source does not make an
unfinished tail eligible. The raw Personal journal is not changed.

## Authorization

All reads fail closed unless the current request satisfies every one of these
conditions:

1. browser session or scoped device credential authentication;
2. active, entitled Team;
3. enabled User and Team Membership;
4. active Workspace and current read or write Workspace Access;
5. active Captured Session Share Grant;
6. active, unexpired source-owner consent;
7. active Conversation Source Access grant; and
8. valid Conversation Source Artifact lifecycle.

Personal deletion or source-owner account disablement makes Team source
artifacts unavailable unless an applicable retention decision preserves the
sanitized artifact. Team retention never makes exact Personal source readable.

Personal API Tokens have no Team source authority. Team, Workspace, grant,
artifact, segment, and viewer identities are bound server-side. Missing or
mismatched resources return no source content.

## Operational Properties

- The exact signed and encrypted Conversation Source Journal remains the
  owner's canonical source. Team reads use separately encrypted sanitized
  Conversation Source Artifacts bound to source generation, committed
  frontier, classifier generation, effective content-policy hash, and artifact
  digest.
- Snapshot mode pins one sanitized frontier. Continuous mode classifies only
  newly committed immutable records and publishes a new sanitized generation
  atomically. A prior ready derivative remains readable while a newer
  generation is being prepared or a classification attempt fails, but only
  while the same grant, source lineage, current classifier and privacy policy
  still authorize it. Once a replacement is ready, an old artifact or chunk ID
  cannot reopen the prior derivative.
- The versioned content policy covers `account_number`, `private_address`,
  `private_email`, `private_person`, `private_phone`, `private_url`,
  `private_date`, and `secret`. Model spans are unioned with deterministic
  structured-key and credential-format detection. This best-effort filtering
  reduces exposure; it does not guarantee anonymization or complete secret
  detection.
- PostgreSQL notifications wake live streams after committed changes. Durable
  database rows remain the replay source.
- Opaque cursors bind replay position to the viewer, Share Grant, and exact
  sanitized artifact generation. Any artifact-ID rollover resets replay to byte
  zero even when classifier and policy hashes are unchanged, preventing a
  prior generation's offset from skipping records in its replacement.
- Client and per-principal stream limits, backpressure bounds, transport
  heartbeats, and event-driven authorization rechecks protect long-lived
  connections without polling.
- Audits contain structural IDs, counts, digests, and action classes only.
- The owner Shares detail presents source access separately as `absent`,
  `snapshot`, `continuous`, or `revoked`. Granting it uses Step-up and warns
  that prompts, tool calls, tool results, Approval Activity, and other
  non-Memory records can be exposed. Revocation uses Native review, closes
  streams, and leaves semantic access unchanged. Parent Share Grant revocation
  makes source access unavailable.
