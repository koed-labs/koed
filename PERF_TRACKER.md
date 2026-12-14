# Recall performance tracker

This tracker starts with commit `000acbe7704d273d2b035d75e21f09a2094dafe9`.
It records database search times and the time a caller waited for a Memory Answer.
Global recall searches across Projects in Personal Memory. Project recall uses
the selected Project.

A leaf search looks for summaries of captured items. Raw fallback searches
captured items directly. A citation identifies a source that supports the answer.

## `000acbe7` Speed up raw fallback and Global leaf search

The database checks approvals for each source in Global leaf search. Project raw
fallback checks which Conversations qualify once per query. The search keeps
the primary citation when a raw source links to several summaries.
[Search details](docs/summary-retrieval.md).

| Database query                   | Before |  After |  Difference |
| -------------------------------- | -----: | -----: | ----------: |
| Global leaf search               | 43.1 s | 15.7 s | 27.4 s less |
| Global raw fallback              | 59.1 s | 37.8 s | 21.3 s less |
| Project raw fallback, first run  | 16.9 s | 17.9 s |  1.0 s more |
| Project raw fallback, second run | 18.8 s | 13.9 s |  4.9 s less |

The Global raw test used one shared result limit across repositories.
The recorded benchmark summary reports 52 comparisons across Global and Project
recall. All 52 matched in the order of evidence, citations, and Conversation
context.

## `1843b937` Cancel unused raw fallback

Raw fallback runs alongside the other searches. Koed stops it if the other
searches fill the requested limit and raw fallback is still running. Koed keeps
raw fallback available when the caller requests it or the other searches leave
room for more evidence. [Cancellation details](docs/summary-retrieval.md).

| Global search replay | Before |  After | Time saved |
| -------------------- | -----: | -----: | ---------: |
| GDPR Phase 1         | 34.6 s | 19.1 s |     15.5 s |
| GDPR Stage 2         | 44.5 s | 20.1 s |     24.4 s |

A database snapshot holds the test data fixed. Each replay pair used one
snapshot and returned the same evidence and citations in the same order. A
Project test that needed raw fallback kept the same eight raw results and their
citations.

## `d118a97a` Keep evidence within follow-up budgets

A prompt budget limits how much text Koed can send to the AI Client. A retry
is another attempt to answer the question. It can carry one complete source
if the full prompt leaves no room for evidence. Expansion reads the items
behind a summary.

Before a follow-up search, Koed estimates what can fit. When space is tight, it
offers known sources for expansion or narrows the search to one result.
[Retry and follow-up details](docs/durable-memory-answer.md#evidence-reference-lifetime).

| Live Stage 2 Project recall                            | Time to answer | Result                                                              |
| ------------------------------------------------------ | -------------: | ------------------------------------------------------------------- |
| Before this commit, without a cited answer             |         60.3 s | The retry delivered no evidence.                                    |
| Before this commit, faster cited run                   |         36.2 s | The worker cited the Project summary.                               |
| Before the follow-up budget check, after the retry fix |         67.9 s | A raw follow-up took 18.8 s and delivered zero sources.             |
| After both changes, first run                          |         38.4 s | The worker expanded one summary and cited the Project summary.      |
| After both changes, second run                         |         33.0 s | The worker expanded one summary and cited the same Project summary. |

The two runs after both changes took 29.5 s and 34.9 s less than the 67.9 s run.
They answered on the first attempt and cited the same source as the earlier
36.2 s run. These live samples show how much the time to answer varied. Tests
forced a retry with little room left and made sure that it kept a complete
source and its citation.

## Capture and Projection measurement

Projection turns captured conversation items into records that Koed can search.
The test used a private database copy and the same search input and evidence
snapshot. Koed captured about seven items per second during the busy runs.
In the Projection runs, Koed also projected those items.

| Median Global leaf time                     |  Quiet | Capture only | Capture and Projection |
| ------------------------------------------- | -----: | -----------: | ---------------------: |
| Leaf search on its own                      | 16.4 s |       16.5 s |                 16.6 s |
| Leaf search with the other searches running | 16.7 s |   Unmeasured |                 18.4 s |

With the other searches running, each condition ran twice. Capture and
Projection added about 1.7 s, or 10%. The evidence and citations matched within
each comparison. Two earlier live runs took 10.8 s and 32.2 s for the leaf
search. The test measured capture and Projection. It left the work of preparing
search data and building summaries for a separate measurement.

## `cbd29c34` Index approval lookups

The new index lists only Conversation items with approval metadata. PostgreSQL
used it for more than 54,000 approval lookups in the Global leaf plan. Those
lookups made zero reads from the table rows.

| Replayed search      |  Before |  After |  Difference |
| -------------------- | ------: | -----: | ----------: |
| Global leaf search   | 12.87 s | 8.83 s | 4.04 s less |
| Global all stages    | 14.50 s | 9.11 s | 5.39 s less |
| Project leaf search  |  8.27 s | 7.59 s | 0.68 s less |
| Project score scan   |  9.26 s | 8.21 s | 1.05 s less |
| Project raw fallback |  7.51 s | 7.73 s | 0.21 s more |

Each value is the median of two runs on the same database copy. The second
pair reversed the test order. All evidence and citations matched. The Project
score scan also returned the same stage counts.

Capture took 0.94 s without the index and 1.01 s with it per 100 synthetic
items. Each value is the median of three runs. The ranges overlapped.

## Project session readiness experiment

Koed checks if a synced Conversation is ready before Recall can use it.
Moving that check from each raw result to each Conversation saved about
0.22 s in the SQL test. The median went from 7.12 s to 6.90 s. All 20
candidate rows matched. The timing ranges overlapped, so the experiment ended
without a code change.

## `0e7b2fa6` Record search and answer times

Koed records the time of the first retrieval pass and each answer attempt.
An answer attempt includes prompt preparation, tool calls, and answer
validation. The tool time in the table is part of the attempt time.
[Timing details](docs/durable-memory-answer.md#queue-and-failure-ownership).

| Live recall                 | First pass | Answer attempt | Tools in attempt | Time to answer |
| --------------------------- | ---------: | -------------: | ---------------: | -------------: |
| Stage 2 Global, first run   |      7.6 s |         18.2 s |            1.9 s |         28.4 s |
| Stage 2 Global, second run  |     10.7 s |         10.2 s |           <0.1 s |         23.1 s |
| Stage 2 Project, first run  |     15.1 s |         14.0 s |            1.1 s |         33.2 s |
| Stage 2 Project, second run |     13.2 s |         14.9 s |            1.5 s |         33.0 s |
| Phase 1 Global              |     10.8 s |         17.8 s |            2.0 s |         33.8 s |
| Phase 1 Project             |     20.4 s |         18.6 s |            1.8 s |         41.7 s |

All six answers included citations and used one attempt. Each queued recall
started within 20 ms. The earlier live Phase 1 runs after raw fallback
cancellation took 47.5 s for Global and 41.9 s for Project.

In those runs, Project recall ran a score scan and then searched the selected
stages. A score scan counts candidates before Koed chooses what to search. In
the slowest Project run, each step took about 10 s.

## Project score scan reuse experiment

The Project score scan can now prepare results for the stages Koed will use.
Koed can reuse those results for one query with a limit of ten or fewer.
Other searches use their usual route. [Evidence handling](docs/durable-memory-answer.md#evidence-reference-lifetime).

| Replayed first pass                                  |  Before |  After |  Time saved |
| ---------------------------------------------------- | ------: | -----: | ----------: |
| Stage 2 Project                                      | 16.69 s | 8.36 s |      8.33 s |
| Phase 1 Project                                      | 16.26 s | 8.38 s |      7.88 s |
| Stage 2 Project with a date filter and limit of five | 11.52 s | 6.27 s | About 5.3 s |

The first two rows use the median of two runs in reversed order. The last row
uses one pair. Each pair used the same database snapshot and query embedding.
All five pairs matched in evidence order, citations, and search budget. Each
pair went from four API calls to one and from eight candidate queries to five.

| Live Project recall | First pass before | First pass with reuse | Time to answer before | Time to answer with reuse |
| ------------------- | ----------------: | --------------------: | --------------------: | ------------------------: |
| Stage 2             |    13.2 to 15.1 s |                 6.4 s |        33.0 to 33.2 s |                    24.7 s |
| Phase 1             |            20.4 s |                 9.0 s |                41.7 s |                    29.0 s |

Each live recall reused three stages and cited the same source as the earlier
Project run. These are live samples of the time to answer. The fixed-snapshot
replays measured the search gain directly.

## Codex answer attempt variance

The replays used the same GDPR Stage 2 question in Personal Global and Project
scope with Codex GPT-6 Luna at Medium, the active dev setting. The test ran the
same Koed answer worker in fresh Codex app-server sessions, one at a time. It
recorded the first retrieval response for each scope and reused it in later
runs. Repeated follow-up tool requests used the recorded response. New tool
requests still used the local API, and their time is included in the attempt.

Five runs per scope used the normal prompt. All ten returned a cited answer on
the first attempt. Global attempts took 10.1–16.1 s and Project attempts took
7.8–14.0 s. These were answer attempt times, after initial retrieval. Koed
includes elapsed search times in the prompt, so the exact prompt text still
varied across those runs. The earlier 18.2 s and 10.2 s live Stage 2 Global
attempts also used Luna Medium. The local tool time differed by 1.9 s across
those two attempts.

Another five runs per scope held those timing annotations at zero. The initial
prompt was byte-for-byte identical within each scope. The test replayed the
same initial Evidence Bundle through the production worker. Both output times
start at turn submission. The table covers successful first attempts.

| Scope   | Cited on first attempt | Answer attempt range (median) | First tool call or text | First final text | Final text streaming |
| ------- | ---------------------- | ----------------------------- | ----------------------- | ---------------- | -------------------- |
| Global  | 4 of 5                 | 9.8–17.9 s (13.8 s)           | 3.7–6.6 s               | 3.9–11.4 s       | 4.6–5.6 s            |
| Project | 5 of 5                 | 8.5–22.8 s (9.5 s)            | 2.4–5.2 s               | 2.4–17.0 s       | 4.9–5.8 s            |

- The three Project runs that answered directly took 8.5–9.5 s. A Project run
  that expanded a source took 14.0 s even though the local tool returned in
  0.07 s. The 22.8 s Project run spent 10.5 s on a follow-up search.
- Two Global runs answered without tools in 9.8 s and 12.9 s. The slower run
  spent 2.7 s more before the first final text. Codex reported 223 reasoning
  tokens in that run and zero in the faster run. Two other Global runs used
  follow-up searches that added 4.8 s and 5.8 s in local tool time.
- One Global run failed citation validation. A retry returned an insufficient
  answer without a citation. The two attempts took 30.2 s combined. The nine
  cited answers covered the core Stage 2 tasks, using different references
  from the planning material. Some answers included additional planning items.

Setup, prompt preparation, and validation outside the Codex turn took about
0.7–1.5 s in the cited runs. Most of the spread arose before the final answer
started streaming. The app-server events show time spent waiting for its
output and for local tools. They provide no separate provider queue or prompt
processing time. This is one question in two scopes, with no runtime setting
or product code change.

## Broad follow-up search investigation

The answer worker checks whether a follow-up is likely to fit the remaining
prompt budget. It can suggest expanding an exact source or reduce the result
limit when space is tight. When a search fits, the worker still sends it to the
chosen retrieval stage. That stage ranks eligible candidates in the accepted
scope. The number of candidates it considers can be larger than the number of
results it returns.

Earlier traces included an 18.8 s Project raw follow-up, a 56.7 s Global raw
follow-up in a run with no citation, and a Global score scan that timed out at
60 s with a limit of one. These were historical cases, recorded before later
retrieval improvements.

### Targeted lookup first

A prompt experiment asked Codex to use supporting evidence it already had,
expand a promising summary when a detail was missing, and start with a
one-result search when it needed a new source. The test ran three pairs each
for Project Stage 2, Global Stage 2, and Global Phase 1 with GPT-6 Luna Medium.
Each case used the same initial model-visible evidence. The order alternated
and follow-up API calls ran live.

| Prompt                | Cited on first attempt | Runs with follow-up database searches | Median answer attempt | Answer attempt range |
| --------------------- | ---------------------- | ------------------------------------- | --------------------- | -------------------- |
| Current               | 9 of 9                 | 2 of 9                                | 14.3 s                | 10.6–23.7 s          |
| Targeted lookup first | 9 of 9                 | 0 of 9                                | 15.3 s                | 10.5–21.4 s          |

The targeted prompt was 1.0 s slower at the median within pairs. It avoided two
database searches that took 2.5 s and 2.7 s. The answers covered the core points
in both arms. Two of nine pairs selected the same complete set of citations.
The other pairs selected different references from the planning material. This
sample did not show a time saving from changing the prompt.

Two of the three scan calls used a different query from the initial question
and received its cached first-pass counts. The response labeled those counts
with the new query. One of these calls preceded a follow-up search. This is a
diagnostic mismatch. The samples do not establish that it caused the search.

### Replay of the search requests

Two passes in reversed order compared the original result limit with a limit
of one. The Global requests also tested one shared candidate pool while
keeping the original result limit.

| Search request        | Original median | One result | Original limit with one pool |
| --------------------- | --------------- | ---------- | ---------------------------- |
| Project raw, limit 10 | 9.15 s          | 9.28 s     | Already one pool             |
| Global raw, limit 20  | 19.67 s         | 4.17 s     | 4.00 s                       |
| Global fresh, limit 5 | 2.16 s          | 2.66 s     | 2.12 s                       |

All three searches still considered 20 candidates when limited to one result.
The Global raw speed difference followed the change in candidate pools. The
extra pool reserves some candidates for the current repository. When Global
raw search does not need that pool, it can check repository provenance after
ranking, for the selected candidates only. The two-pool query needs provenance
earlier to choose candidates for the current repository.

Both Global replays kept the original result count and source order when
using one pool at the original limit. A separate comparison also matched the
primary citations. Scores and observed references differed in both queries.
The older Global raw attempt ended without a citation, so those matches only
verify the current retrieval responses. Reducing the Project raw request to
one result kept a source from the ten-result response, but neither response
included the original answer's selected citations.

The measured Global raw saving was 15.67 s on this query. The experiment
points to the cost of selecting current-repository candidates during raw
retrieval. A production optimization would need to preserve that pool's
eligibility, ranking, and observed references. The prompt and search policy
used by the app stayed unchanged during the investigation.

## Prepared Project stages for hinted requests

A distinct retrieval hint previously disabled prepared Project stages for
the whole first pass. Now each eligible scan can prepare results for its own
query. It uses the remaining first-pass budget after charging all scans.
Stage routing, authorization and the follow-up reserve stay the same.

The Cloud replay used PostgreSQL 17 with pgvector and JIT disabled, one
synthetic named Project with 64 Memory Events and 64 linked LCM Leaves, and
fixed vectors in place of the Embedding Service. The production first-pass
planner called the repository in process. The baseline dropped the
prepared-stage budget before each scan, matching the earlier hinted route.
Each row covers 12 measured pairs after two warm-up pairs, with order
alternated. The p95 is the maximum in this sample.

| Semantic hints | Search calls before → after | Candidate SQL before → after | Embedding requests before → after | Median before → after | p95 before → after |
| -------------- | --------------------------- | ---------------------------- | --------------------------------- | --------------------- | ------------------ |
| 1              | 5 → 2                       | 13 → 10                      | 5 → 2                             | 1,360 → 1,003 ms      | 2,494 → 1,984 ms   |
| 2              | 5 → 3                       | 17 → 15                      | 5 → 3                             | 1,254 → 953 ms        | 1,711 → 1,185 ms   |

Every pair matched evidence, citations and search budget charges. The timing
covers the first pass, including database and evidence preparation work.
The saved HTTP or embedding inference time and the effect on live Memory
Answer latency still need measuring.

## Global raw repository provenance experiment

The earlier single-pool replay did less work and changed some scores and
observed references. This experiment kept both pools. Before ranking, a
prototype query checked current-repository eligibility over the same source
references with a boolean aggregate. It built the full repository and branch
metadata only for selected candidates.

The fixture used PostgreSQL 17 with pgvector and JIT disabled, a fixed
query embedding, and 128 Memory Events with one Memory Node link each
across two Git Anchors. An unfiltered replay at limit 20 ran 12 measured
pairs in alternating order after two warm-up pairs. Evidence, ranking,
scores, primary citations and observed references matched on all pairs
and in one comparison with a fixed date filter.

| Global raw with both pools                                | Median  | Slowest of 12 |
| --------------------------------------------------------- | ------- | ------------- |
| Resolve full provenance before ranking                    | 92.2 ms | 114.8 ms      |
| Check eligibility first, resolve provenance after ranking | 91.8 ms | 103.4 ms      |

The median difference was 0.4 ms. This fixture had two simple repository
assignments and does not represent the earlier slow trace. Retest on a
larger snapshot that includes overrides, conflicting observations and
multiple links per source. The production query stays as it was for this
experiment.

## Start scoped leaf search when its parents are ready

A score scan previously waited for the raw count and every primary stage
before starting scoped leaves. Scoped leaves now start when authorized
rollup results are ready. The scan still waits for every stage before
returning counts. All-stage searches still check whether the authorized,
deduplicated primary evidence fills the requested limit before cancelling
raw fallback.

A controlled repository replay simulated a 5 ms rollup query, a 30 ms scoped
leaf query and a 60 ms raw query. Each variant ran 12 measured scans after
two warm-ups. The stage diagnostics matched with elapsed times removed.

| Score scan                                 | Median  | Slowest of 12 |
| ------------------------------------------ | ------- | ------------- |
| Scoped leaves wait for every initial stage | 94.4 ms | 95.8 ms       |
| Scoped leaves start after the rollup       | 63.5 ms | 64.9 ms       |

The replay measures the change in scheduling with simulated I/O. The
authenticated PostgreSQL test also passed, including authorization of scoped
children. Pool wait and throughput under concurrent Memory Answers are still
open. Earlier scoped leaves can compete for the same connections, so this
change makes no pool size or concurrency limit adjustment.

## Time the raw candidate query retry

A selected raw source with multiple Memory Node links makes the optimized
query rerun the original candidate query to preserve the primary citation.
The raw stage now reports `candidateRetryDurationMs` separately. It includes
the retry time in the stage duration. A prepared result reused later does
not report a second retry.

The PostgreSQL 17 fixture used pgvector, JIT disabled, fixed embeddings
and 64 Project Memory Events. The replay made 12 requests for 20 results
with one link per source, then 12 with a second link on each source.

| Project raw          | Candidate SQL executions | Median first query | Median retry | Median request |
| -------------------- | ------------------------ | ------------------ | ------------ | -------------- |
| One link per source  | 1                        | 100.9 ms           | —            | 116.4 ms       |
| Two links per source | 2                        | 102.6 ms           | 111.2 ms     | 234.8 ms       |

The two-link fixture also returned ten results instead of twenty. Duplicate
link rows can consume candidate slots, so resolving links after ranking
would need tests at the result boundary as well as tests of tie order and
citations. A second run verified that the new field appears only when
the original query is rerun. The production retry query was kept.

## Keep the interactive embedding slot for a one-chunk input

A short interactive query used to release the scheduler after tokenization
and request a second slot for inference. A queued background batch could
start between those steps. The Embedding Service now keeps the slot for
inference when an interactive request has one input and produces one chunk.
Multi-chunk and background requests still release the slot between batches.

A controlled model used three background batches, a gate on the first
batch, 25 ms waits for the remaining batches and a 5 ms query inference.
Each variant measured 20 runs after four warm-ups. Interactive time starts
when the current background batch is released with the query waiting.

| Embedding schedule                        | Interactive median | Interactive p95 | Background median |
| ----------------------------------------- | ------------------ | --------------- | ----------------- |
| Separate tokenization and inference slots | 31.1 ms            | 32.7 ms         | 58.4 ms           |
| One slot for the short query              | 5.4 ms             | 5.8 ms          | 58.1 ms           |

In every changed run, inference followed tokenization without a background
batch in between. Both requests returned the same vectors and token counts.
The wait durations were simulated. Live inference, mixed request sizes and
LCM Summary load still need measuring to estimate production impact.

## Codex reasoning-effort replay in Cloud

The planned comparison used a fixed synthetic Evidence Bundle, GPT-6 Luna,
and alternating Medium and Low settings. The Medium baseline ran first
through the real Memory Answer worker. It timed out before producing a cited
answer in both the default sandbox and the approved network-enabled run.
A minimal request through the Codex CLI confirmed that this Cloud environment
returned HTTP 403 Domain forbidden for the Codex model and Responses endpoints
on `chatgpt.com`.

No Low versus Medium latency or citation comparison was possible. These
timeouts are connectivity failures and are excluded from answer latency
measurements. Re-run the paired comparison in an environment with a working
Codex connection, holding the evidence and tool responses fixed. Measure
session start, time to first final text, follow-up calls and validation retries.
The result does not support changing the reasoning setting or prompt.

## Reuse evidence token counts during prompt trimming

Each trimming pass can tokenize the same evidence in its full and compact
representations. A bounded cache now starts when trimming begins and lasts
for that prompt build. It reuses counts only for identical serialized text
under the same model. The worker still counts each resulting full prompt.

The production answer worker received ten synthetic summaries with a stubbed
database and AI Client. Each variant ran 12 measured invocations after four
warm-ups. Two repetitions measured time from worker entry to prompt
submission. The regular case used a 48,000-token ceiling and did not trim.
The 12,000-token ceiling forced trimming.

| Scenario        | Baseline medians | Changed medians | Baseline p95s | Changed p95s |
| --------------- | ---------------- | --------------- | ------------- | ------------ |
| No trimming     | 96–102 ms        | 94–105 ms       | 105–114 ms    | 100–117 ms   |
| Forced trimming | 352–369 ms       | 225–236 ms      | 403–427 ms    | 277–284 ms   |

The prompt bytes, final token count and citations matched within each
scenario. The savings apply to local prompt preparation. No connected AI
Client or database latency was included.

## 14 December 2026 local commit-by-commit benchmark

The comparison used a private copy of this machine's Personal Memory database,
PostgreSQL 17, and the saved GDPR Stage 2 and Phase 1 questions. The Project
hinted case added one semantic reformulation to the Stage 2 question. Each
revision supplied its own first-pass planner and retrieval code. The planner
called the database repository in process. Query vectors came from the local
Qwen Embedding Service and were reused after the first request for each query.
This isolates retrieval and evidence preparation from the AI Client and the
live MCP transport. The early revisions ran without the approval index, which
was enabled on the copy for the later revisions.

### Headline retrieval timings

Each anchor has two observations in opposite revision order. The earlier
anchor on this machine, `cc312114`, uses the same product code as `056f5b8f`.
The final revision tested was `bbc63ff2`.

| First pass                  | Before initial fix `31821b88` | Initial fix `000acbe7` | Previous local `cc312114` | Final `bbc63ff2` | Saved since initial fix | Saved since previous local |
| --------------------------- | ----------------------------- | ---------------------- | ------------------------- | ---------------- | ----------------------- | -------------------------- |
| Global Stage 2              | 12.44 s                       | 12.33 s                | 4.15 s                    | 4.06 s           | 8.27 s (67%)            | 0.09 s                     |
| Global Phase 1              | 11.76 s                       | 11.60 s                | 4.05 s                    | 4.05 s           | 7.55 s (65%)            | <0.01 s                    |
| Project Stage 2             | 10.20 s                       | 8.70 s                 | 4.04 s                    | 4.07 s           | 4.63 s (53%)            | 0.03 s longer              |
| Project Phase 1             | 9.87 s                        | 8.58 s                 | 4.08 s                    | 4.03 s           | 4.55 s (53%)            | 0.06 s                     |
| Project Stage 2 with a hint | 10.46 s                       | 9.30 s                 | 8.58 s                    | 4.48 s           | 4.82 s (52%)            | 4.11 s (48%)               |

Across all 62 measured first-pass replays, each case kept its ordered
evidence, scores, source context and citations. The final observations ranged from 4.02 s to
4.12 s for the four unhinted cases, and 4.43 s to 4.52 s for the hinted case.
Differences under a tenth of a second against the last local revision fall
within the variation seen in these replays.

### Each revision after the last local benchmark

The table reports one observation at each intermediate commit and the median
of two at the anchors. The hinted result used five logical search passes in
all revisions. The physical calls also show how often retrieval would have
requested an embedding without the replay cache.

| Revision   | Change                                          | Global Stage 2 | Hinted Project Stage 2 | Physical calls for Project |
| ---------- | ----------------------------------------------- | -------------- | ---------------------- | -------------------------- |
| `cc312114` | Previous local benchmark                        | 4.15 s         | 8.58 s                 | 5                          |
| `b1a0d764` | Reuse Project stages for hinted requests        | 4.18 s         | 4.52 s                 | 2                          |
| `e8d7ebad` | Document the deferred provenance prototype      | 4.10 s         | 4.51 s                 | 2                          |
| `38b5688d` | Start scoped leaves when rollups finish         | 4.11 s         | 4.43 s                 | 2                          |
| `afa0aa36` | Measure raw candidate retry time                | 4.14 s         | 4.50 s                 | 2                          |
| `f86900a3` | Keep the short interactive embedding slot       | 4.05 s         | 4.64 s                 | 2                          |
| `b8a2002b` | Document the blocked Cloud reasoning replay     | 4.03 s         | 4.40 s                 | 2                          |
| `b6fcbf8c` | Reuse evidence token counts during trimming     | 4.12 s         | 4.58 s                 | 2                          |
| `91f768e9` | Restore standalone events in Global raw search  | 4.08 s         | 4.43 s                 | 2                          |
| `70808c8c` | Let budget-reduced searches return zero matches | 4.06 s         | 4.57 s                 | 2                          |
| `bbc63ff2` | Document follow-ups                             | 4.06 s         | 4.48 s                 | 2                          |

On the saved broad Global raw request with both candidate pools active, the
last local and final revisions took 8.10 s and 7.59 s in one replay each. All 20
ordered hits and citations matched. The deferred provenance commit contains
measurements of an uncommitted prototype. Its checked-in query ran in the
revision table above.

### Live AI Client samples

The real answer worker used Codex GPT-6 Luna Medium after retrieval on the
same snapshot. Each cell is one sample measuring worker time through answer
validation. The app's request queue and MCP transport are outside this
measurement. All six samples answered on the first attempt with one citation
and covered the core Stage 2 tasks. The final and previous local revisions
selected the same citation within each scope.

| Stage 2             | Initial fix `000acbe7` | Previous local `cc312114` | Final `bbc63ff2` |
| ------------------- | ---------------------- | ------------------------- | ---------------- |
| Global              | 25.39 s                | 18.98 s                   | 23.92 s          |
| Project with a hint | 21.93 s                | 24.12 s                   | 19.47 s          |

The final hinted Project sample saved 4.65 s from the previous local sample.
First-pass time fell from 8.49 s to 4.57 s. The final Global sample took 4.94 s
longer than the previous local sample. Both first passes took about 4.1 s, and
the Codex attempt durations were 14.61 s and 19.52 s, respectively. These are
individual live observations. The headline comparisons use the paired
retrieval benchmark.

The local connection also completed the reasoning replay from `b8a2002b`.
Two alternating Medium and Low pairs used the same initial Global Stage 2
prompt and evidence. Medium attempts took 11.77 s and 14.22 s. Low attempts
took 7.55 s and 9.16 s. Medium used live follow-up tools in both samples and
spent 0.92–1.17 s waiting for them. Low answered directly. All four answers
had a citation. The selected references differed in each pair. This
comparison used one question. Medium is the reference in the live timings above.

### Targeted benchmarks and regressions

| Commit     | Fixture                                                                                                            | Before → after                                                        | Verified behavior                                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `38b5688d` | Score scan with simulated 5 ms rollup, 30 ms scoped leaf, and 60 ms raw queries. 12 runs per revision.             | 98.5 → 63.9 ms                                                        | Stage diagnostics matched. The scoped leaf request could overlap the raw count.                                                                                                                                |
| `afa0aa36` | PostgreSQL Project raw search with two Memory Node links per source. Six runs per revision.                        | 56.4 → 61.2 ms                                                        | Two candidate queries and identical evidence and citations. The added timer reported a 30 ms median retry. A one-link fixture made one candidate query, returned 20 results in 29.4 ms, and reported no retry. |
| `f86900a3` | A short embedding queued behind simulated background batches. 20 runs per revision.                                | Interactive wait 33.7 → 6.5 ms. Background completion 60.4 → 60.3 ms. | Tokenization and inference ran together. Vectors and token counts matched.                                                                                                                                     |
| `b6fcbf8c` | Prompt submission with the AI Client stubbed. 12 runs per budget and revision.                                     | Forced trimming 118.0 → 80.7 ms. Standard budget 36.9 → 38.0 ms.      | Prompt bytes, token counts and citations matched.                                                                                                                                                              |
| `91f768e9` | PostgreSQL Global raw search with a standalone Memory Event and another User's event. Six runs per revision.       | 27.5 → 30.8 ms                                                        | Owner evidence and its citation went from zero to one. The other User's event stayed outside the result.                                                                                                       |
| `70808c8c` | A Project follow-up reduced to one result by its prompt budget. Eight runs per revision with no matching evidence. | 5.6 → 6.0 ms to submit the fixture prompt                             | The tool went from a strict-limit error to a successful empty result. The answer worker returned `not_found` in one attempt.                                                                                   |

The scheduling and prompt fixtures measured individual operations.

A separate two-hint Project replay compared `cc312114` with `b1a0d764`.
Two pairs in reversed order cut the median first pass from 8.83 s to 5.69 s
and physical calls from five to three. The five logical search passes and
all 29 ordered sources and citations matched.
