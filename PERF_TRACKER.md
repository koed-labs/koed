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
