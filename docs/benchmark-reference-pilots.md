# Reference Memory Results

Historical selected-cohort comparisons used `gpt-6-luna` High for answering and,
where applicable, judging. Koed used its production Memory Answer workflow and
local LCM preparation, not backend answer synthesis. Products used their own
memory workflows. These are method adaptations, not official leaderboard runs.

## Matched Product Comparison

| Benchmark and metric           |   Koed | MemPalace | Mem0 OSS | Hindsight | Cognee OSS | No history | Full history |
| ------------------------------ | -----: | --------: | -------: | --------: | ---------: | ---------: | -----------: |
| LongMemEval-S, correct / 32    |     30 |        18 |       22 |        21 |         27 |          4 |           31 |
| MemoryAgentBench, correct / 60 |     30 |        31 |       17 |         6 |         26 |          3 |           45 |
| BEAM, ordinary-ability mean    | 0.4812 |    0.4480 |   0.4450 |    0.3644 |     0.4715 |     0.1343 |       0.5304 |
| BEAM, event-ordering mean      | 0.4174 |    0.2633 |   0.2631 |    0.2607 |     0.2712 |     0.1749 |       0.3444 |

LongMemEval-S has 32 question histories, including two abstentions. Some source
sessions overlap, so histories are not necessarily statistically independent.
The upstream rubric and yes/no parsing were retained, with Luna replacing the
official judge model and generation settings.

MemoryAgentBench uses FactConsolidation / Conflict Resolution: 60 questions
across single- and multi-hop 6k, 32k and 64k tasks, sharing only three source
contexts. Scoring preserves upstream normalized substring exact match and the
official newest-serial-number rule. It needs no model judge. Sixty questions
must not be presented as sixty independent histories.

BEAM uses ten frozen 100k-tier histories and twenty questions per history.
The table separates 180 ordinary-ability rubric scores from twenty ordering
scores (`tau_norm`); neither mean is a factual-accuracy percentage. The original
upstream track remains distinct from the local question-erratum track. The
upstream rubric judge's omission of the question from its input is retained.

## LongMemEval Retrieval

On the thirty answerable questions, Koed's session-level recallAny / recallAll
was 1.000 / 0.967 at five results and 1.000 / 1.000 at ten. Its nDCG was 0.9659
at both cutoffs. Abstentions are excluded from these denominators, not from QA.

These are retrieval diagnostics, not QA accuracy. Native chunk windows and
competitor session indexes have different budgets; equal rank cutoffs do not
establish equal amounts of evidence. Summary evidence is not automatically
credited as every underlying source session.

## Curated Memory Panel

A later matched LongMemEval-S development panel used the same 32 frozen
questions, fresh answers in each condition, Luna High helper/reader/judge and
Luna Medium LCM. It is separate from the product comparison above.

| Condition           | Correct | Newly stored notes |
| ------------------- | ------: | -----------------: |
| Transcript + LCM    |   28/32 |                  0 |
| Combined original   |   29/32 |              4,733 |
| Combined exhaustive |   24/32 |             30,741 |

All 96 scored outcomes were valid, with no recorded fallback or retrieval
errors; one invalid build-change trial was excluded and repeated. Original
curation gained one question and lost none against this baseline; exhaustive
curation gained one and lost five. This small development panel does not
establish a superior default. Candidate selection alone does not show that
notes caused a gain or displaced better evidence.

## Interpretation

Questions, answers and rubric labels remain evaluator-only, outside prepared
Memory. Small, reused development cohorts do not establish generalization or
run-to-run variance. Preserve raw external grades when references are disputed;
corrected protocols require separate results. Token counts include cache reads
where reported; API-equivalent estimates are not subscription charges, and
unmeasured local compute or preparation is not free.

See [historical coding baselines](benchmark-baselines.md) for Terminal-Bench 4
and SWE-ContextBench Lite, including the distinct 20- and 40-history studies.
