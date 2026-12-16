# Benchmark Method Validity

Completed model calls are not, by themselves, a valid quality baseline. A
benchmark needs a declared method, complete outcome accounting and evidence
that its fixtures, caller contract and scoring measure the intended behaviour.

## Method Boundaries

Record the dataset revision and selection, source transformation, model roles
and reasoning, instruction condition, presentation contract, scorer or judge
version, runtime and source fingerprints. Keep distinct methods in separate
tracks even when they use the same case IDs.

The tool-choice method identifies read-only diagnostic and decision tasks. Its
judge must receive the fixture inventory, actual returned Memory Answer
wrappers, declared native capabilities and retained action observations. A
requested action is not evidence that it succeeded. Missing historical action
results remain unavailable; they must not become invented edits or test runs.

The reference reader's compact Memory Answer presentation uses the same public
compaction and completion formatter as the MCP Server. Detailed internal worker
diagnostics remain private. Recalled text retains the normal untrusted-evidence
markers and escaping; the benchmark must not instruct the reader to trust it
unconditionally. Full-history and no-history controls retain their own source
contracts rather than being presented as recalled tool output.

This presentation parity does not make a one-shot context reader an interactive
MCP client. It does not validate tool discovery, choosing when to recall,
background collection, follow-up requests, Capture Hooks or temporal filters.
Those require separately named integration or behaviour tests.

## Scoring And Disputes

Preserve the external benchmark's official primary metric and its pinned
answers. Upstream answer ambiguity, a judge's inconsistent decision and a
scorer implementation error are different findings. Record each against the
exact input/output artifact and method version; do not silently edit source
facts, replace official gold or remove inconvenient cases.

Keep supplementary source-grounding reviews or adjudications separate from the
original primary score. Declare their selection and rubric before running the
review, apply them consistently across the selected arms, and retain their
model, effort, prompts, raw responses and usage. Do not repeatedly judge only
failed cases until a preferred score appears. No model training or additional
normal-use Memory Answer reviewer is implied.

An official task timeout or known contract failure can be a scored failure.
Provider interruption, unavailable judge output and missing evidence instead
need their own explicit states. A known hard failure may intentionally skip
semantic judging: that is not a judge transport failure. Report planned,
observed, valid, graded and excluded denominators separately.

Deterministic checks enforce mechanical contracts such as task identity,
authorisation, JSON shape and exact evidence references. Semantic correctness
and support require the declared semantic assessment, not keyword presence.
Neither a passing format check nor a successful process exit proves quality.

## Repair And Revalidation

Keep previous raw subjects, scores and runtime bindings immutable. Version a
fixture, presentation or judge-input repair as a benchmark-method change,
separately from a Koed product change. Add focused tests of the intended
contract and use offline parity or saved-response replay where possible.

Reuse subjects or control arms only when their complete relevant inputs and
required observations are demonstrably compatible. A changed task requires new
subjects; missing observations cannot be reconstructed by guessing. Validate
the affected comparison consistently, not just its failures. Preserve attempt
lineage and quota interruptions without favourable retries.

Readiness can be qualified: a small adapted pilot can be useful without being
an official leaderboard result or a production-faithful integration test.
Publish remaining limitations before expansion or competitor comparisons.
Judge model, dataset split, context and Memory budgets, caller behaviour and
coverage must be aligned before treating published numbers as a ranking.

## Expansion And Product Changes

Estimate preparation, answering and judging separately using measured phase
time and native usage. Durable prepared Memory may be reused only under a
verified compatible transformation and storage contract. Preserve unknown cost
and token coverage rather than substituting zero or character-based estimates.

Choose independent held-out histories before tuning, and report regressions,
latency, token/cache use and resource costs alongside quality. Privacy,
authorisation, source fidelity and the connected AI Client synthesis boundary
are constraints, not benchmark-score trade-offs. A limited baseline repair
does not authorise expanded campaigns or product tuning.
