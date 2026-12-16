# Historical Benchmark Baselines

These are selected-cohort development results, not leaderboard scores or a
ranking of models. Different corpus sizes, instructions and model settings are
separate experiments. Missing measurements remain unknown.

## Terminal-Bench 4

The matched product comparison used 20 CPU-only tasks, three attempts per task,
and a frozen corpus of 20 reference-assisted successful histories. Coding used
`gpt-6-luna` Max; Koed's Memory Answer helper used High and LCM used Medium.
The unchanged official task verifiers determined passes.

| Condition                     | Passes |
| ----------------------------- | -----: |
| Koed, transcript + LCM        |  40/60 |
| MemPalace                     |  22/60 |
| Mem0 OSS                      |  21/60 |
| Hindsight                     |  20/60 |
| Cognee OSS                    |  17/60 |
| No memory, historical control |   7/60 |

This measures reuse of prior successful experience, not first attempts on unseen
tasks. Each product used its own memory workflow. Runs occurred at different
times; repeated attempts on a task are not independent observations. The earlier
[20-task comparison](benchmark-results.md) recorded 38/60 for Koed under its own
historical setup; it is not the 40/60 observation above.

### Curated Memory Comparison

Combined Exhaustive adds notes proposed from both User and Agent messages to
the same transcript and LCM base. The proposer used Luna High, without an
independent reviewer or tool-output extraction. Coding, helper and LCM settings
remained Max, High and Medium respectively.

| Evaluated tasks | Frozen histories | Transcript + LCM | Combined Exhaustive |
| --------------- | ---------------: | ---------------: | ------------------: |
| Original 20     |               20 |            40/60 |               41/60 |
| Second 20       |               40 |            32/60 |               25/60 |

The first row completed on December 14, 2026; the second on December 15.
The second row has three graded attempts for every task, including separately
recorded infrastructure recoveries. Ungraded setup failures were excluded;
graded zeros were retained. The transcript comparison includes its corrected
verifier result.

These rows must not be pooled into a 40-task Combined Exhaustive score: the
original 20 used a 20-history corpus, while the second 20 used 40 histories.
The original 20 had 15 tasks pass at least once with Combined Exhaustive versus
17 with transcript + LCM. The second 20 had 12 pass at least once with Combined
Exhaustive. These observations do not demonstrate an overall curation benefit.

## SWE-ContextBench Lite

A separate retrospective pilot used ten preregistered evaluation tasks from
eight repositories, one Luna Max attempt per task and condition, with ten
independently generated prior source sessions. Official patch verifiers scored
Koed, MemPalace, Mem0 OSS and Hindsight at 1/10 each; Cognee OSS and no memory
scored 2/10 each.

Koed attempted recall on all ten tasks; MemPalace and Mem0 recorded no lookup.
No lookup is not a retrieval failure. Product-specific tool guidance differed,
and the source pool could include a newer unrelated session from the same
repository. This is not the full 99-task Lite benchmark or evidence of a general
coding improvement. Invalid setup attempts were excluded separately.

See [reference memory results](benchmark-reference-pilots.md) for QA and retrieval.
