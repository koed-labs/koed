# Personal recommendations

**Implementation status · 24 December 2026.** Nothing in this document runs in
Koed Desktop or a Koed server. The branch has an
[offline evaluator](../packages/evals/src/recommendations/README.md), a
[read-only history reader](../packages/db/src/recommendation-snapshot-repository.ts)
that applies the access and evidence checks below, a
[bounded vector search](../packages/core/src/recommendations/similarity.ts) and
an offline version of [Project suggestions](../packages/core/src/recommendations/project-suggestions.ts).
Project suggestions have only run on invented data, so their accuracy on real
history is unknown. Everything else is a proposal. This document grants no permission to read
history or invoke an AI Client.

An earlier local pilot matched a fixed list of phrases. It had its own tables,
triggers, Desktop section and Codex review. It has been removed because the
design no longer builds on it. The code remains on the `epic/rec-engine`
branch for reference.

## Decision

Build one owner-scoped recommendation engine in the local Personal deployment.
Put eligibility, comparison, evidence, feedback, review and presentation in a
shared base. Add three detectors on top of it, in this order.

| Order | Detector                                    | Question it answers                                                              | What the User can do                              |
| ----: | ------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------- |
|     1 | [Project suggestions](#project-suggestions) | Which named Project does this unassigned Conversation belong to?                 | Add it themselves in the usual way, or dismiss    |
|     2 | [Patterns and issues](#patterns-and-issues) | What does the User keep asking for, and which problems keep coming back?         | Save, hide, or copy a proposal                    |
|     3 | [Agent evaluation](#agent-evaluation)       | Did the agent meet the target and stay on track, and what repeatedly went wrong? | Save, hide, copy a proposal, or dispute a finding |

Project suggestions come first because existing memberships supply answers to
test against. They exercise the comparison code before anything depends on
interpretation. Agent evaluation comes last because it needs evidence the
engine does not read today and judgements that need their own validation.

Derive candidates incrementally from eligible Personal Memory. Compare locally
first. Spend AI Client tokens only on bounded questions the User has elected
to ask. Keep every detector useful, or clearly unavailable, without an AI
Client. Recommending a model or reasoning effort is out of scope. History
cannot show that a different setting would have produced the same result.

A useful suggestion answers four questions. When does it apply? What could
the User stop repeating or correcting? Which independent examples support it?
What would change if the User adopted it?

For example, suppose a User repeatedly asks for release notes in audience
order, always with a migration section. An installed writing skill might
already explain how to write release notes. A useful **Improve** card offers
the ordering and migration convention for this Project. It shows the evidence
and where the convention would apply. A skill name alone cannot establish
that the convention is already a default.

| User outcome | Offer when                                                            | Example                                                     |
| ------------ | --------------------------------------------------------------------- | ----------------------------------------------------------- |
| **Create**   | A repeatable activity lacks a reusable aid                            | A checklist for turning reviewed findings into agreed fixes |
| **Improve**  | An existing practice repeatedly needs the same additional instruction | An output convention attached to a specific task            |
| **Automate** | A bounded mechanical step recurs with a predictable input and result  | A proposed check for missing release-note sections          |

These outcomes apply to patterns, issues and agent evaluation. In the first
release the User can inspect, rate, hide, save for later or copy a proposal.
File edits, skill installation, changes to instructions, scheduling and
workflow execution remain outside this feature. A rating cannot become an
instruction, an approval, a Curated Memory assertion or evidence for another
recommendation.

No detector acts. A Project suggestion names a Project and changes nothing.
The User adds the Conversation through the existing Project controls.

## Why this design

One retrospective 90-day study compared screening the same eligible history
with GPT-6 Luna at medium reasoning. The five known patterns came from
previously reviewed suggestions. Strict recovery required matching prior
evidence in at least two Conversations on each side of the study split,
three dates and three normalised wordings.

| Screening strategy                  | Calls | Reported tokens | Strict recovery |
| ----------------------------------- | ----: | --------------: | --------------: |
| Broad scan                          |     8 |         311,747 |             5/5 |
| Local selection                     |     1 |          21,904 |             3/5 |
| Require LCM cues as well            |     1 |          20,526 |             3/5 |
| Initial incremental replay          |     4 |          33,071 |             1/5 |
| Slower replay with fresh evidence   |     5 |          38,378 |             4/5 |
| Balanced sample and focused recheck |     2 |          31,252 |             5/5 |

The last variant selected 173 requests and revisited 21. It saved 89.975%
of screening tokens. It used the evaluation split for sampling and was tuned
after inspecting earlier runs. Production must earn comparable coverage with
time and Conversation diversity alone. The incremental replay missed a
pattern under the strict rule. A fixed first-match decision can be premature.

The User judged both sets of five selected proposals useful. Those ten are
regression cases from one history. The second set pooled methods. It cannot
establish the precision of any one detector. The study used 715,304 tokens
across all 34 calls. Adding the same measured workflow and interaction passes
to both screening paths would reduce the estimated saving to 70.2%. Meter
each optional path separately. Neither a price nor a subscription allowance
can be inferred from token counts.

## Ownership and flow

```mermaid
flowchart TB
    T[Transcript Watcher] --> P[Existing capture and Projection]
    P --> M[(Eligible Personal Memory)]
    P --> L[Existing embeddings and LCM]
    L --> M
    M -->|Committed changes and bounded catch-up| W[Worker · local discovery]
    W --> R[(PostgreSQL · candidates, evidence and feedback)]
    R <--> A[Personal API · policy, ranking and work claims]
    A <-->|Owner-scoped reads and decisions| D[Desktop via Electron main]
    A <-->|Opt-in lease and checked result| S[Local AI Runtime]
    S <-->|Minimal redacted evidence| C[Isolated AI Client]
```

| Component                              | Responsibility                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `packages/core`                        | Pure identity, evidence, comparison, scoring and ranking functions, plus the detector contract, shared with evaluation |
| `packages/db`                          | Drizzle schema, owner-scoped queries, access checks, invalidation, transaction and lease invariants                    |
| `apps/worker`                          | Low-priority page processing, reconciliation, expiry and local ranking. No model credentials                           |
| `apps/api`                             | Authenticate, resolve scope, enforce lifecycle, serve the feed, account for usage and validate optional review results |
| `packages/shared`                      | Versioned request, response, capability and error contracts                                                            |
| `packages/mcp-server` Local AI Runtime | An optional review service under the existing `koed-server` supervisor, with an independent flow assignment            |
| `apps/desktop`                         | Owner-scoped presentation and feedback. Electron main mediates all Personal API access                                 |
| `packages/evals`                       | Fixtures, replay, challengers and blinded review. Production packages never import the evaluator or its CLI            |

Keep the [Transcript Watcher and Local AI Runtime boundary](adr/0025-mcp-v2-local-ai-runtime-ownership.md).
No Capture Hook payload changes, extra ingestion pass, new embeddings, LCM
threshold changes, summary schema changes or dependencies on the Recall path.
The backend never invokes a generative model. A crash or backlog in discovery
must leave capture, Projection, LCM and Memory Answer available.

Start with one standalone local Personal authority. A remote target, unknown
topology or replicated topology without a compatible recommendation contract
advertises the feature as unavailable. Do not enable a second worker on a
replica. Before expanding support, define the portable result, authenticated
feedback and dismissal history, budget authority and revocation protocol under
[ADR 0051](adr/0051-single-personal-semantic-computation.md). Replicate
accepted results under that authority and rebuild local indexes. On a
topology change, stop dispatch, fence old work and require a new capability
check. Do not silently reuse a local budget on a new backend.

## Shared comparison base

A detector declares what it reads and how a result qualifies. The base does
the rest. A detector cannot open its own database connection, call an AI
Client, write a membership or render its own card.

| The base provides                                                     | Each detector declares                                            |
| --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Owner, lifecycle, Capture Policy and source checks                    | Input kinds, and the consent they need                            |
| Dirty work, paging, expiry and invalidation                           | Scope, such as selected Projects or unassigned Conversations      |
| Nearest-neighbour lookup and clustering over the same prepared inputs | Unit of comparison and compatibility checks                       |
| Source references, support counts and contrary evidence               | Qualification rule, abstention rule and ranking                   |
| Feedback, suppression, export, pause and erase                        | Stable suggestion key and permitted decisions                     |
| Review previews, reservations, usage and result checks                | Whether review is allowed, its question, schema and own allowance |
| Feed, evidence view and coverage state                                | Card fields                                                       |

Version the detector, comparison contract and qualification rule separately.
Enable, pause, rebuild and erase one detector without affecting another. An
absent or failed detector hides its own results and leaves the others usable.

### Comparing requests and Conversations

Use two operations. **Nearest** ranks labelled Conversations against one
Conversation. Project suggestions use it. **Cluster** groups items that
repeat. The other two detectors use it. Nearest compares every permitted pair
once, in [nearest.ts](../packages/core/src/recommendations/nearest.ts), and
stops with an error at its comparison or time limit. Cluster starts from the
bounded search in [similarity.ts](../packages/core/src/recommendations/similarity.ts).
Only the offline evaluator uses either today.

1. Prepare one item per complete User request, with its existing whole-turn
   vector, Conversation, time and parsed qualifiers. Represent a Conversation
   by its set of request items and current Leaf vectors. Do not average them
   into a single vector, because one Conversation can cover several topics.
2. Use existing vectors only. A missing vector reduces coverage. It never
   triggers an embedding. Compare vectors produced under the same exact
   document contract. [ADR 0071](adr/0071-embedding-space-compatibility.md)
   qualifies query-to-document pairings for Recall. That does not qualify
   comparing two documents from different producers. Qualify that separately
   before mixing them.
3. Let vectors nominate neighbours. The current evaluator groups by exact
   parsed action before it compares vectors, so it can miss the same request
   phrased differently. Search neighbours first, then check compatibility.
   Measure both orders on the same frozen history before replacing one.
4. Check meaning after similarity. “Use bullets” and “don't use bullets” can
   sit close together. Compare polarity, conditions, order, named tools and
   destinations. Send unresolved pairs to optional review or abstain.
   A similarity score is never shown as confidence and never counts as support.
5. Bound every search by items, comparisons and time. Report what was skipped.

Do not carry the evaluator's 0.90 threshold into production unexamined. It
tests mechanics on fixtures. Choose thresholds per detector on development
history, freeze them, then measure on unseen history.

### Prove it offline before storing anything

Start with no tables, triggers, routes or Desktop changes. The comparison
functions are pure and take prepared inputs, so the evaluator can run them over
the read-only history reader. Extend the reader to include unassigned
Conversations under the same checks. A detector gets storage and a surface only
after it passes its offline gate.

When storage is needed, key settings, observations, candidates and feedback by
owner **and detector**. Let an observation reference a Conversation, a request
or a tool record. Give each detector its own generation, so changing one
selection does not discard another index. Measure the cost of change tracking
during a large Historical Import before choosing between row triggers,
statement triggers and a change consumer. It would run on every installation.

## What may count

The User enables each detector separately, for named Projects. An optional
Personal-wide selection requires its own explicit choice. Default to off.
Consent for one detector does not extend to another.

| Detector            | Reads                                                                                            | Never reads                           |
| ------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------- |
| Project suggestions | User requests and completed Leaves in unassigned Conversations and the chosen candidate Projects | Tool output, agent replies            |
| Patterns and issues | User requests and completed Leaves in the selected Projects                                      | Tool output, agent replies as support |
| Agent evaluation    | The above, plus agent replies, tool records, turn endings and token usage, under its own consent | Hidden reasoning, transcript files    |

Use the [canonical membership predicate](adr/0069-canonical-personal-project-recall.md)
with a pinned owner and selection. A missing Project, excluded Conversation or
unresolved identity cannot expand the selection. Reading unassigned
Conversations is a distinct selection that the User enables for Project
suggestions. It is not a fallback for the others. Account for overlapping
Projects once per logical occurrence. Do not infer independent Projects from
multiple memberships of a single Conversation. A Project page can show only
support and counts independently valid within that Project.

Use the [snapshot reader](../packages/db/src/recommendation-snapshot-repository.ts)
and [snapshot adapter](../packages/evals/src/recommendations/snapshot.ts) as
the reference for parity tests. Extract shared predicates rather than running
a full snapshot transaction on every change.

1. Verify owner, Personal visibility, active lifecycle, current selection,
   effective enabled Capture Policy, absence of a Capture Pause, current
   Projection, and source readiness before decrypting. Apply the same checks
   at hydration, claim, dispatch, result acceptance and display. Missing keys
   or ambiguous provenance exclude evidence. Report incomplete coverage.
2. Admit complete user-authored logical submissions as requests. Deduplicate
   checkpoint copies and retries by logical identity. Never assemble split
   prompts from uncertain chunks. Exclude Approval Activity, system
   scaffolding, reviewer sessions and generated recommendations. Only agent
   evaluation may admit tool records and agent replies. It treats them as
   evidence of what happened and never as User requests.
   The worker never opens transcript files or the Conversation Source Journal.
3. Use existing whole-turn vectors only with verified input and compatible
   contracts. A missing vector does not block exact or lexical matching.
   Completed LCM Leaves are an optional route to relevant Memory Events.
   Require current revision, complete authorised lineage and exact grounding.
   Keep the branch's strict rejection for an invalid anchor set at launch.
   Evaluate supported-anchor recovery separately. A Leaf, a boundary context
   item or an AI reply cannot add a second occurrence of a User request.
4. Exclude Team materialisations, Notes, Curated Memory, historical approvals
   and derived review outputs as discovery inputs in v1. An owned Personal
   source remains subject to Personal checks regardless of sharing. Never
   publish recommendations through Team sharing, MCP tools or Recall.

## Incremental processing

Use a durable dirty set in PostgreSQL. Upsert an opaque owner and source
reference plus a new generation alongside each committed change to an
eligible input. Coalesce repeated updates. Queue messages only wake the
worker. The dirty set survives dropped messages. Policy, Project, source
and lifecycle changes advance a visibility generation in the write
transaction so a stale page becomes unusable immediately.

For initial opt-in, register the change consumer first. Walk the detector's
window in bounded keyset pages, with a fixed end time. The window is 90 days
except for Project suggestions. Drain concurrent invalidations
and additions before declaring coverage current. Page by stable owner and
source keys. Use change generations for progress and occurrence time for
recurrence. A late import with an old timestamp must still be observed.
Scan for missed revisions periodically and reconcile old contributions at
the moving window boundary. Keep backfill progress separate from live work.

```text
claim a bounded page of dirty keys under an expiring lease
for each key
    load current authority, source revision and existing contributions
    derive replacement observations from permitted evidence or an empty set
    in one short transaction
        compare owner, generation, revision and lease again
        replace old contributions, including removals
        recompute affected groups and adjacent workflow steps
        invalidate changed evidence packets and their dependent cards
        acknowledge only the generation just processed
yield to foreground work and persist the page checkpoint
```

Use one low-priority scan per owner. Start with pages of at most 100
submissions and 1 MiB of hydrated text, subject to an elapsed-time limit.
Split oversized pages. Mark an oversized individual record as a coverage gap
instead of looping. Never wait on an AI Client in a database transaction.
On a detector change, build a separately versioned index, catch it up, then
switch the active version atomically. Keep the evaluator's bounded comparison
and deadline guards. Expose backlog age, partial coverage and rebuild progress.

## Project suggestions

Suggest a named Project for a Conversation that belongs to none. Imported
history often lacks a usable Git Anchor. On one test machine described in
[ADR 0070](adr/0070-inferred-git-anchors-for-unresolved-history.md), 113 of
140 Conversations were unresolved.

**Recorded evidence comes first.** Folder and Git Anchor hints rest on
recorded facts and already have a [review flow](organizing-conversations.md#review-hints-before-applying-them).
Offer a content-based suggestion only when no eligible hint exists. Similar
content cannot establish a Folder, a Git Anchor or where work took place.
Never create or correct either from it.

1. **Select.** Take main Conversations with no effective membership in any
   named Project. The 90-day window does not apply, because imported history
   is often older. Work from the newest backwards in bounded pages. Skip
   subagent Conversations and those with fewer than two complete requests and
   no completed Leaf. Never suggest a Project that currently excludes the
   Conversation.
2. **Compare.** Find the nearest Conversations inside each candidate Project.
   Count each neighbouring Conversation once, so one long Conversation cannot
   carry a Project. For each request, measure how much closer it is to one
   Project than to Projects in general, so requests common to all of them,
   such as “run the tests”, add nothing. Then compare the result with
   Conversations known not to belong to that Project. This corrects for Project
   size and for how far apart a model places text. At least two candidate
   Projects are needed.
3. **Decide.** Require the Conversation to stand out from those outsiders, to
   resemble the Project's own members, to have several independent neighbours
   and to lead the next Project clearly. A small Project, or one that mixes
   unrelated work, often gets no suggestion. If two Projects are close, show both with neither
   preferred. Otherwise say nothing. “No suitable Project” is a normal result.
4. **Explain.** Show up to three similar Conversations from the suggested
   Project, with dates. State that the match is based on content. Do not show
   a percentage.
5. **Leave the decision to the User.** The card links to the Conversation and
   the Project. The User adds it with the existing controls or dismisses the
   card. A dismissal is remembered for that Conversation and Project. Remove
   the card once the Conversation belongs to any named Project.

The engine never writes a membership and never treats a suggestion as one. An
unanswered or dismissed suggestion does not affect
[Project Recall](adr/0069-canonical-personal-project-recall.md) or Team sharing.
If the suggested Project is used by an active
[sharing rule](recall-and-continuous-sharing-model.md), the card must say so,
because adding the Conversation would extend what is shared.

Do not suggest creating a Project. One-click assignment is a possible later
step. It needs its own preview, version checks and undo, and evidence that Users
accept the suggestions.

When a User adds a Conversation after seeing a suggestion, the membership can
inform later comparisons. Record that a suggestion was shown so evaluation can
exclude it and the engine is not scored on its own output.

This detector makes no AI Client calls.

## Patterns and issues

A **pattern** is an instruction, preference or workflow the User repeats. An
**issue** is a problem that recurs. Both come from the same clustering step
and differ in what qualifies. No list of phrases is involved.

1. Cluster compatible requests within the selected Project.
2. Split a cluster when the examples disagree on polarity, conditions or
   scope. Keep contrary examples attached.
3. Apply the qualification rule below. Discard one-off work on a shared topic.
4. Describe the cluster. Without review, a card states observed facts only,
   such as “Similar request in five Conversations”, with links to the examples.
   With optional review, the AI Client can judge whether the examples express
   the same instruction and draft a proposal under the
   [drafted text rules](#text-drafted-by-an-ai-client).

A contradiction narrows or withholds the cluster it concerns, not every
suggestion for the same task.

### Selection and ranking

Start with general task and constraint extraction. Keep privately validated
examples out of shipped rules. Represent a preference as a trigger, target,
choice, polarity, conditions, order and scope. Match equivalent wording only
when the same proposed change works for each example. Preserve negations,
exceptions, specific tools and before/after distinctions. Keep counterexamples
alongside supporting evidence.

| Signal                 | Required evidence                                                                 | Treatment                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Repeated preference    | Same task and additional instruction across Conversations                         | Primary release path, including successful routines                                              |
| Friction or correction | Specific observed problem, relevant response and repeated preventable cause       | Keep established deterministic checks. Separate product tests from actual corrections            |
| Workflow               | Distinct ordered User requests for the same objective, each with valid references | Start with two-step transitions. An AI report can describe an outcome but cannot prove execution |
| Implicit choice        | A concrete choice between real alternatives repeated in comparable circumstances  | Research only. Bare assent, option positions and isolated exceptions give no standing preference |

Count each Conversation once towards independent support. Preserve request
counts separately. Collapse copied openings for diversity, keep meaningful
variations, and avoid letting one long Conversation dominate. Exact actions
and rare phrases can nominate matches alongside
[vector neighbours](#comparing-requests-and-conversations), including where a
vector is missing. Record any work skipped.

**Proposed gates.** Queue a pattern after four independent
Conversations on three dates with three distinct normalised wordings. Queue
an issue after three independent Conversations on two dates. The evaluator
already uses three Conversations for problems. The date rule is new. Identical
error text is expected, so wording diversity does not apply. A report that a
problem occurred is different from a request to test for it.
Require current evidence, a concrete step saved and an explanation of
coverage. Prefer Project scope. Offer a Personal default only with opt-in
and independent support in at least two Projects. A conflict narrows the
trigger or holds the card for review. A silent period lowers rank and never
proves reversal. Strong new contradictions withdraw the card immediately.

For the first scan, sample up to ten examples per candidate across older and
newer evidence, favouring distinct Conversations, contexts and wording.
Include counterexamples first. Split large requests only for display or
analysis, retaining verified boundaries and marking omissions. A missing
qualifier must cause abstention. Never use evaluation labels, holdout
membership or future evidence to fill a production sample.

For ongoing discovery, coalesce changes. A due time alone cannot launch a
model. Revisit an inconclusive group when at least three new Conversations
add material evidence. Allow one focused recheck per changed packet within
budget. Reuse prior decisions while the evidence, scope and contract remain
valid. New counts alone need no call. Explicitly track the difference
between rechecking a changed packet and retrying an unchanged one.

Compare the requested trigger and behaviour against current coverage. A named
skill is evidence of a capability. Require an applicable default covering
the full constraint to suppress a proposal. Read optional local configuration
through an authorised, read-only, root-bounded local adapter. Never traverse
arbitrary repository files, follow escaping links or run skills. Keep device
paths, skill bodies and instructions local. Use versioned capability facts.
Unavailable coverage is unknown. When coverage changes, re-evaluate affected
cards without forgetting feedback.

Merge only compatible trigger, action, polarity, scope and outcome. Union
source references before counting. Keep narrower exceptions distinct.
Rank eligible proposals by verified benefit and confidence first, then
independent Conversation and date support, recency and new evidence. Use a
stable owner-scoped key to break ties. Interleave distinct tasks before a
second suggestion for the same activity. Serve at most ten cards, including
fewer or none when evidence is weak. Never pad the list with acknowledgements.

## Agent evaluation

Review past agent work and look for causes that repeat. Ask two questions
separately, because an agent can wander and still finish, or stay on track and
fail.

| Question              | Compares                                                   | Answers                                                   |
| --------------------- | ---------------------------------------------------------- | --------------------------------------------------------- |
| Was the target met?   | What the User asked for against evidence of the result     | Met, partly met, not met, or cannot tell                  |
| Did it stay on track? | The agent's actions against the target current at the time | On track, drifted then recovered, drifted, or cannot tell |

**Cannot tell** is a full answer. Many Conversations simply stop, and silence
is neither success nor failure. Always report how many answers fall there.

### The target can move

Build a timeline of the User's requests before judging any work. Each request
adds to, narrows, replaces or cancels the target. Judge each stretch of work
against the target in force when it happened. A change of direction by the User
is never drift. Extra work the User accepts or continues from is not drift
either. If the requests do not establish a target, both answers are cannot tell.

### Evidence of the outcome

| Strength | Evidence                                                                                                                     | Limits                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Strong   | The User explicitly confirms or rejects the result. A relevant test or build ends successfully after the last related change | A passing test shows only what it covers. A reply of “thanks” is weak    |
| Useful   | The User corrects the work, repeats the request, interrupts, asks for an undo, or returns to the same problem later          | An interruption can have unrelated causes. Similar later work can be new |
| Weak     | The agent says it finished                                                                                                   | Never enough for met on its own                                          |

Coverage differs by AI Client. Report it per client and never compare clients
on partial evidence.

| Evidence                 | Current state                                                                                                                                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User and agent messages  | Captured for the supported clients                                                                                                                                                                                      |
| Tool success or failure  | The Codex parser reads command exit codes and status. The Claude Code and Pi parsers keep the original records without extracting an outcome. Antigravity and Grok Build capture keeps messages, not tool records       |
| Turn endings             | Codex records completed and aborted turns. Claude Code completions come from a live hook signal, so imported history lacks them. Grok Build records successful endings only. Verify every client before relying on this |
| Token usage              | Codex transcript turns are recorded. Claude Code records are retained, and any usage in them is not extracted. See [token attribution](token-usage-attribution.md)                                                      |
| Merged or reverted later | Not recorded. Do not infer it                                                                                                                                                                                           |

Extract missing signals from retained records in Projection. Do not add an
ingestion pass or have the detector open transcripts.

### From one Conversation to a suggestion

1. **Screen locally.** Use corrections, repeated requests, interruptions and
   failed commands to choose Conversations worth reviewing. Include some with
   no such signals, or the results describe only failures.
2. **Review.** Goal judgements need an AI Client. Send a bounded, redacted
   packet under separate consent. Require a citation for each answer. Check
   the citations locally and turn an unsupported answer into cannot tell.
3. **Look for repetition.** Cluster the causes of partly met, not met and
   drifted work within one kind of activity. Apply the pattern gate of four
   Conversations on three dates.
4. **Suggest.** Show the denominator and a concrete change. For example, “In
   5 of 12 interface tasks the agent also changed unrelated files and you
   asked it to undo them. Consider a scope rule for this Project.”

Do not show a score for a single Conversation, a ranking of clients or models,
or a trend across periods with different coverage. A finding can be disputed,
which hides it until it is reviewed again. These records concern the User's own
Personal Memory. Never expose them to a Team or use them to assess a person.

Token use supports a finding and is never a verdict. Repeated identical reads,
retries of the same failing command and very large tool output are observable
waste. A high total alone is not. State usage as recorded and mark missing
usage as unknown.

## Durable state and removal

Use [Drizzle and the existing repository pattern](adr/0003-drizzle-schema-and-hybrid-db-repositories.md).
These are proposed logical records. Include the owner in every key, join,
foreign key and uniqueness constraint. Authorise before decrypting. Apply
the [protected storage boundary](curated-memory.md#protected-storage) to all
recommendation content, including inferred behaviour, support references,
drafts and feedback. Keep plaintext operational metadata minimal.

| Record                     | Identity and invariant                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings                   | Owner, detector, selection, consent generation, modes, budget and effective flow. Compare the reviewed version on writes                                                   |
| Dirty work and checkpoints | Source or selection key, pending and applied generations, lease fence and retry time. One active generation per key                                                        |
| Observations               | Detector, stable logical occurrence, representation revision, detector version and contribution key. Point to source evidence. No second transcript store                  |
| Candidates and support     | Detector, stable opaque candidate ID, semantic key, scope, version, status and support edges. Unique per candidate and logical occurrence. Index the reverse source lookup |
| Feedback                   | Candidate lineage, scope, decision, optional expiry and reviewed version. Separate relevance, usefulness and adoption intent                                               |
| Review work and usage      | Packet identity, contract, consent version, attempt, reservation, fence, terminal outcome and measured or unknown usage. One accepted result per work identity             |

Use the [logical source adapter](adr/0033-generic-logical-memory-source-revisions.md)
for durable source bindings. Pin an exact source revision when creating
durable review work. Do not materialise a new generic revision on every
ingestion cursor movement. Use separate owner-keyed, domain-separated
digests for the stable suggestion and the changing evidence packet.
The suggestion key binds scope and normalised intent. The packet binds
ordered logical sources and revisions, selection and policy generations,
coverage facts, redaction, detector, prompt, schema and execution contract.
A wording edit must not evade a dismissal. A changed target or reversed
instruction must not inherit approval.

Candidates move from collecting to eligible to visible. A rule with sufficient
evidence can publish a deterministic explanation. An ambiguous candidate stays
hidden pending review. Suppression and withdrawal override any queued result.

- **Useful** and **Save** retain an owner preference about the card. **Dismiss**
  suppresses the same suggestion across surfaces until undone. **Already
  covered** suppresses it until the applicable coverage changes. **Snooze**
  expires at a User-selected time. An evidence dispute hides the card for
  revalidation. No decision raises access or authorises an action.
- **Pause or lost eligibility** hides dependent content, including cached
  counts, and stops new work. Rebuild from currently permitted sources before
  resuming. A Capture Pause does not delete Memory. Changing recommendation
  settings cannot change capture.
- **Expiry, deletion or replacement** removes contributions through the
  reverse index. Invalidate affected text and results even if the remaining
  count is still sufficient. Recompute before showing the card again. Hard
  purge removes source-derived payloads and dangling identifiers. Keep a
  suppression only if its surviving basis is permitted. Forgetting all
  recommendations also clears saved cards, feedback and suppression keys.
  Retain only non-content usage totals needed for the active budget window.
- **Turn off** stops scans and review, cancels outstanding work, invalidates
  feed cursors and hides cards. Provide a separate explicit erase action.
  Include owner-visible saved decisions in Personal export. Expire unsaved
  candidates when support leaves the window. Never keep evidence alive
  merely because a card is saved.

## Optional AI Client work

An [offline replay planner](../packages/evals/src/recommendations/README.md#optional-semantic-review-in-a-frozen-replay)
now supports an explicitly requested review of unresolved preferences. It
excludes choices already established in the Project, bounds numbered evidence
and validates the entire response against the current evidence. A change
to one review criterion can reuse decisions for unchanged rules under the
same authority and shared contract. The evaluator separates diagnostic
calls from review costs and records incomplete usage as unknown. The
following design describes review inside the product, including additional
providers and scheduled work. None of it is implemented.

Use a new, independently configurable review assignment following
[Local AI Runtime settings](local-memory-agent-settings.md) and the
[Curated Memory review lifecycle](curated-memory.md#flow). Leave existing
assignments unchanged. Require a supported instance, a compatible model and
a current capability snapshot. A local runtime may send data to an external
provider. Show that destination, scope, sample size and estimated usage
before opt-in. Do not switch providers or fall back to backend synthesis.

| Mode             | Additional generative usage                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| Off              | Zero. No discovery or review                                                                                |
| Local discovery  | Zero. Local rules and existing compatible artifacts only                                                    |
| Review now       | One explicitly requested bounded review, including any disclosed recheck                                    |
| Scheduled review | Separate opt-in for materially changed evidence. Ship behind a second capability after replay qualification |

Proposed settings are **zero automatic calls by default**, at most
**40,000 total tokens and two calls for initial review**, and **40,000 total
tokens and five calls per rolling 30 days** across _all_ review of patterns
and issues.
The initial review also counts against the rolling limit. Retrying setup,
switching Projects or changing modes cannot reset it. Use one in-flight call
per owner. Coalesce scheduled work at most once per 28 days, with a bounded
follow-up within that run. No timer-only analysis, unused allowance rollover
or per-message model hook. A due batch with no new eligible evidence costs
zero. These are proposed admission ceilings, not a guarantee about provider
billing. The supervisor may impose lower limits.

**Allowances per detector.** The limits above apply to patterns and issues.
Project suggestions have none, because they make no calls. Agent evaluation reads
longer material and needs its own allowance, preview and consent. Measure real
packets offline before proposing a number, and keep its review disabled until
one is set. An owner-wide ceiling covers every detector. Unused allowance never
moves between them.

### Text drafted by an AI Client

Clusters and evaluation findings have no prepared wording, so reviewed cards
may show a drafted title and proposal. Treat a draft as untrusted.

- Accept one short title and one short proposal in plain text. Reject links,
  paths, identifiers, code, markup, quotations and text copied from an example.
- Require numbered support for the draft. Recheck the supporting requests,
  qualification rule and contrary evidence locally before showing it.
- Label the card as drafted with the named AI Client. Keep the evidence beside it.
- Never apply a draft, add it to an instruction file or pass it to an agent.
  Exclude it from Recall and from later detection.
- If a draft fails, show the observed facts alone or nothing. Do not retry
  automatically.

Test these checks with adversarial drafts before Desktop displays any of them.

### Review steps

1. The API checks eligibility and consent, acquires a versioned work claim
   and builds a bounded packet. The Local AI Runtime prepares the exact
   provider input. Use opaque evidence labels, only necessary redacted
   excerpts and short contextual replies when needed. Limit to ten examples
   per candidate and 200 distinct requests per run. Prefer diversity and
   disagreements over volume. Show incomplete coverage if truncated.
2. Before dispatch, lock the owner budget and recheck the packet digest,
   authority and lease. Reserve a call and an upper bound covering input,
   protocol overhead, reasoning and output. Count cached tokens. Refuse
   automatic dispatch when the adapter cannot bound usage, the quota is
   unknown, the budget is exhausted or the provider is unavailable. Defer
   work rather than truncate away a condition. Keep room for a planned
   recheck within both limits.
3. Dispatch from the Local AI Runtime in an ephemeral isolated worker.
   Disable tools, repository instructions, ambient conversation context,
   further network tools and recursive capture. The configured AI Client
   transport is the only model path. Treat every excerpt as untrusted data.
   Cancel on lease loss, scope change, shutdown or timeout. Interactive
   Memory Answer, capture and required summary work have priority.
4. Accept only a bounded schema containing proposal type, trigger, change,
   exclusions, support and contrary labels, or abstention. Reject unknown
   IDs, invented citations, invalid order and unsupported permissions.
   Resolve labels server-side, recheck support and commit under the same
   fence. Render inert text. A stale or invalid result cannot publish.
5. Settle actual usage even for a rejected result. Release an unused
   reservation only on confirmed non-dispatch. If dispatch is uncertain,
   debit the reservation, show unknown usage and prevent automatic retries.
   If reported usage exceeds the bound, record the overage and suspend
   scheduled calls. Expiring a lease cannot erase consumption. Fencing
   guarantees one accepted result, not one charged attempt.

**Example.** With a 40,000-token budget and a first call reporting 23,500,
16,500 remains. A second call bounded to 10,000 can start. If it reports
7,752 the remaining allowance is 8,748. If it times out after dispatch and
usage is unknown, reserve the full 10,000 against the window, leaving 6,500.
Concurrent callers cannot spend the same remainder. No fresh work starts
until the ambiguous attempt is reconciled or the window expires.

## Desktop and API contract

Expose availability separately for discovery, User-requested review and
scheduled review. Older clients ignore the capability. An absent capability
hides the feature and cannot trigger work. Follow the
[Personal Memory Desktop IPC contract](personal-memory-desktop-ipc.md).
Electron main checks the expected backend and owner on every operation and
retry. Tokens and service origins stay out of the renderer.

The following routes are proposed under `/v1/personal/recommendations`.
Derive the owner from authentication. Never accept raw evidence, filesystem
paths, model instructions or owner overrides from a card action.

| Operation                                      | Request and result                                                                                                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /settings`, `PUT /settings`               | Read modes, allowed selection, current assignment, usage and effective limits. Require expected version and explicit consent for each expansion                    |
| `GET /feed`                                    | Detector, selected scope and opaque cursor. Return up to ten authorised cards, feed revision, coverage state and refresh time                                      |
| `GET /cards/:id/evidence`                      | Pin reviewed card version. Return at most three redacted examples from distinct Conversations with current navigable references, dates and any important exception |
| `POST /cards/:id/feedback`                     | Expected version, idempotency key, decision and optional snooze time. Return the new version and disposition                                                       |
| `POST /reviews`                                | Detector, reviewed selection, preview digest, expected settings version, accepted upper bound and idempotency key. Return a receipt without blocking the UI        |
| `GET /reviews/:id`, `POST /reviews/:id/cancel` | Return progress, remaining budget and terminal reason. Cancellation stops further dispatch                                                                         |
| `POST /erase`                                  | Separately confirmed owner action with expected settings version. Fence all work before purging                                                                    |

Bind cursors to owner, selection, feed revision and expiry. Reuse of an
idempotency key with different arguments fails. A changed card or stale
cursor requires refresh. Return a uniform unavailable response for absent or
unauthorised references. Reserve the claim, heartbeat, hydration and result
operations for the authenticated runtime channel. General Personal API Token
access alone must not enable scheduled spend or impersonate a reviewer.
Use a short-lived, single-use owner confirmation bound to the exact review
or consent change through the trusted Desktop control path. Require that
path to exist before enabling paid work.

The ranked page shows the proposed change, trigger, scope, support counts,
latest support, exceptions and whether AI Client review occurred. Keep
evidence collapsed. Distinguish no qualifying evidence from waiting for
Projection, unavailable access, budget exhausted and review paused. A
future digest and Floating Kin can read the same eligible card IDs and
feedback. They cannot initiate reviews. Hide source excerpts in notifications.
Never show a Personal-wide count in a Project-only surface.

## Rollout and acceptance

Each step depends on the one before it. A detector can stay in an earlier
stage while another moves on.

| Step                              | Release condition                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Shared base, offline           | Nearest-neighbour search and the detector contract run in the evaluator over the read-only reader, including unassigned Conversations. Search compares every permitted pair or stops at its limit. No schema change |
| 2. Project suggestions, offline   | The accuracy gate passes on User-labelled unassigned Conversations. No model calls                                                                                                                                  |
| 3. Project suggestions in Desktop | Storage is keyed by owner and detector. Dismissal, exclusion, later membership and deletion remove cards. Shared Projects are labelled. Nothing writes a membership. Import cost is measured                        |
| 4. Patterns and issues            | Clustering finds useful, distinct patterns on unseen history. Drafted text passes adversarial tests                                                                                                                 |
| 5. Agent evaluation, offline      | Evidence extraction is verified per AI Client. Answers agree with blind User labels on unseen Conversations                                                                                                         |
| 6. Agent evaluation in Desktop    | Separate consent and allowance work end to end. Findings show denominators and coverage                                                                                                                             |
| Later. Scheduled review           | Each detector shows the same safety properties after restart, quota loss and concurrent requests                                                                                                                    |
| Later. Wider availability         | Qualify each topology and supported AI Client independently. Keep a kill switch for each detector and a separate one for model dispatch                                                                             |

Every step keeps explicit opt-in, one local authority, cross-owner isolation,
encrypted storage, export and purge. On-demand review also needs
provider-specific isolation, token reservation, cancellation, race and
capture-loop tests. A missing capability leaves local results usable.

Instrument counts, lag, elapsed and CPU time, peak memory, index size,
incomplete scans, exclusions by reason, suppressed duplicates, queue age,
calls, reserved and actual tokens, unknown usage and rejected completions.
Use owner-local diagnostics by default. Exclude prompt text, proposals,
Project names, source references, paths, per-User fingerprints and model
output from logs and metrics. Rollback disables dispatch first, increments
the fence, hides incompatible cards and restores the last compatible index
only after rechecking eligibility. Preserve feedback and usage debits.

### Quality and cost gates

These gates differ by detector because a wrong result costs something
different in each.

- **Project suggestions.** Hide the memberships of assigned Conversations and
  predict them, using only earlier Conversations as neighbours. An existing
  vector cannot have text removed from it, so repeat the test without requests
  and Leaves that contain a path, URL or remote, or that are copied across
  Conversations. A repository named in plain words can still give the answer
  away. Compare with always choosing the largest Project. Report
  directly added Conversations separately from those matched by an Anchor.
  Then have the User label a sample of genuinely unassigned Conversations,
  including “none of these”. Hidden memberships are easier than real gaps, so
  only the second sample can pass the gate. Target at least 90% correct among
  suggestions shown. Report how often the detector stays silent.
- **Patterns and issues.** Use the gates below. Compare clustering with AI
  Client discovery on the same scope and slots.
- **Agent evaluation.** Have the User label 30 to 50 past Conversations for
  both questions before seeing any answer. Cover several activities, clients
  and outcomes. Target at least 80% agreement on met against not met where
  both gave a verdict. Report cannot tell separately, along with the interval
  for so small a sample. Weight a false “met” as the worst error. Do not ship
  findings if agreement is lower.

For patterns and issues, apply the following.

Freeze the ten reviewed ideas as private regression cases. Check in only
independently written synthetic analogues. Keep known-pattern recovery,
new discovery and usefulness of delivered cards separate. Freeze selection,
limits and detectors before collecting unseen history. Evaluate in event
order. Keep related Conversations in one partition. Compare the same
eligible scope and ten slots, randomise method-blind review and include
displaced candidates. Never count unreviewed cards as positive.

- Require recovery of all ten known cases on authorised replay. Test short
  replies, missing skill labels, copied openings, negation, changing
  instructions, contradictory choices and a fully covered workflow.
- Target at least 80% useful as written among rated top-ten cards and at
  least 90% of distinct useful opportunities in the reviewed broad baseline.
  Report review coverage, empty slots and sample sizes. Count duplicates and
  already-covered suggestions separately, targeting less than 10% each.
- Target at least 90% fewer **total incremental recommendation tokens** than
  the equivalent broad path, including discovery, review, rechecks and
  failed attempts. Report tokens per newly useful, distinct recommendation.
  A zero denominator is undefined. Track time from qualifying evidence to
  first display, missed items and avoidable reminders after adoption.
- Require zero model calls for inactive days, unchanged evidence or replayed
  event IDs, and zero new recommendation-triggered embeddings or summaries.
  Test an access revocation between hydration and dispatch and again before
  publication. Simulate a crash after provider acceptance, a stale lease
  racing a replacement, and an unverifiable token receipt.

These are proposed gates. The existing results support further offline work.
They do not establish a general production yield or a safe default schedule.
See the [implementation backlog](../TODO.md#personal-recommendations).
