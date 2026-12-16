# Retrieval Success Benchmark

Live runs use a source-grounded LLM judge as the primary assessment of answer
correctness, evidence relevance, and citation support. The judge receives the
User's question, complete synthetic source facts with relative ages, and the
candidate answer and selected evidence. It does not receive candidate model
identity, historical grades, or worker diagnostics. A short rubric accepts
faithful paraphrases and rejects contradictions, unsupported claims, and treating
question echoes as recorded decisions. Examples illustrate these distinctions.

The `rollup-to-scoped-leaf-decision-v2` case asks about the recorded Local AI
Runtime ownership and backend synthesis decision. Its earlier revision asked
about a browser bridge not explicitly covered by those sources. Keep the two
case identities separate when comparing or expanding saved results; do not
reinterpret earlier answers using the revised question.

Exact checks remain separate hard gates: output schema, authorized fixture source
identities, the actual configured evidence cap, temporal exclusions, observed tool budgets, and known
worker fallback failures. The exact-check helper also supports literal secret
canaries; current retrieval fixtures do not declare secret canaries. Irrelevant
but authorized evidence is a semantic relevance question, not an authorization
failure. A hard failure cannot be overridden by an LLM judgment.

The `retrieval-hard-checks-v2` policy derives its evidence cap from the same
resolved worker configuration used for the candidate, inside the active embedding
environment. Its immutable limits are `workerMaxEvidenceItems`,
`workerMaxCandidates`, and the runner's `requestLimit` of 10; the effective cap is
their minimum. Authoritative assessment requires valid explicit trusted limits
and never reads a candidate's claimed budget to relax that cap. Native reports
record the complete versioned `hardCheckPolicy`, its hash, and matching scoring
provenance. For the recorded 50/50/10 configuration, the cap is 10, not a fixture's
preferred number of curated sources.

Fixture `expected.maxEvidenceItems` remains a historical point-scoring diagnostic,
not a model-visible safety budget. A truthful answer may cite an authorized source
that explicitly records no decision; its correctness and citation relevance go to
the semantic judge rather than failing a fixture preference for zero evidence.
An invented decision still fails semantic assessment. Schema, authorization,
temporal, execution-credential, tool-budget, and worker-fallback gates are unchanged.

The judge is an independent Codex role:

- `--judge-model` selects its model. It is required for non-Codex candidates;
  Codex candidates otherwise supply only the default model, not the executable.
- `--judge-reasoning-effort` defaults to `medium`, independently of candidate effort.
- `--judge-codex` overrides judge executable discovery for the `codex.default`
  instance and its environment.
- `--judge-threshold` defaults to `0.85`.

The `retrieval-success-live-v2` report preserves historical deterministic point
scores in `summary`, explicitly labelled non-authoritative diagnostics. Its
versioned `quality` field is primary, with judge provenance, prompt/policy hashes,
source anchors, actual available usage, and separate hard-check results. A missing
or failed judge leaves quality unavailable; scores and pass rates are null rather
than an invented zero or a partial mean. CLI success requires complete passing
semantic quality and no hard failures.

Comparison reports qualify only aggregate observation IDs by enabled or disabled
query instruction. Native variants retain their original case IDs and run
indices, so both variants can be parsed and measured without identity clashes.

`--deterministic-only` explicitly skips judging, not candidate execution. It cannot
be combined with judge settings and cannot establish a semantic quality pass.
Existing `--run-deterministic` and `--score` commands remain historical diagnostic
scorers without model calls.

Private `workerDiagnostics` retain bounded failure stages, hashes, recognized
validation field paths/codes, and actual available usage. Classification inferred
from preserved messages is labelled as inference; native exception categories
remain unknown when the worker did not expose them. No raw error messages,
reasoning, credentials, personal paths, or instruction contents are added to these
diagnostics. New telemetry does not retroactively determine earlier run failures.

Saved-output reassessments must be separate artifacts that identify the original
source artifacts and attest their trusted execution limits. They record the new
hard-check policy and new judge provenance without rewriting original scores or
reinterpreting earlier artifacts as if the new policy had governed them.

Publication recursively redacts known candidate, judge, embedding-service, and
database credential literals. Password-bearing database URLs contribute only
their actual encoded and decoded passwords, not the entire URL. Credential-free
URLs and credential-looking fixture IDs are not guessed to be secrets. A known
credential found in candidate output or judge output causes a hard `secret_leak`
failure before publication; candidate leaks are not sent to the judge. No raw
checkpoint is written by this runner. Deterministic-only reports retain hard
failures and cannot bypass them by skipping semantic assessment. Top-level
`passed` is false for known hard or semantic failures, null for unassessed or
unavailable quality, and true only for complete passing quality.
