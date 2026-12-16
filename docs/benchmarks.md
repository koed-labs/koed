# Benchmark CLI

The benchmark CLI in `packages/evals` wraps Koed's existing evaluation runners.
It is evaluation infrastructure, not a production queue or backend synthesis
service. Start with discovery and an unpaid plan:

```bash
pnpm install --frozen-lockfile
pnpm benchmark --help
pnpm benchmark list --json
pnpm benchmark schema
pnpm benchmark plan --config packages/evals/examples/benchmark-smoke.json
```

The package command builds its workspace dependencies. Native Python/Harbor
runners need their own locked environment. `plan --all` inventories the catalog
and prerequisites; it does not create an executable default campaign. Planning
does not start AI Clients, download datasets or images, or generate sources.

For scores, see [historical coding baselines](benchmark-baselines.md) and
[reference memory results](benchmark-reference-pilots.md). Read
[method validity](benchmark-validity.md) before changing a measured protocol.

## Choose A Workflow

| Workflow                          | Entry point                                 | Guide or boundary                                     |
| --------------------------------- | ------------------------------------------- | ----------------------------------------------------- |
| Engine invariants                 | Common `plan` / `run`                       | `general-memory`, deterministic                       |
| Tool selection and async behavior | Common `plan` / `run`                       | Explicit guidance condition for live subjects         |
| Memory Answer quality             | Common `plan` / `run`                       | [Retrieval success](retrieval-success-benchmark.md)   |
| LCM Summary quality               | Common `plan` / `run`                       | [LCM generation](lcm-summary-generation-benchmark.md) |
| Terminal-Bench replay             | Common `plan` / `run`, native replay config | [Experience Replay](experience-replay-benchmark.md)   |
| BEAM                              | Direct `beam` command                       | Separate plan and durable resume                      |
| LongMemEval-S                     | Direct `longmemeval` command                | QA or retrieval mode                                  |
| MemoryAgentBench                  | Direct `memoryagentbench` command           | FactConsolidation QA                                  |
| Curated Memory                    | Direct curated commands                     | Intake and Curated-only diagnostics below             |

`list` is authoritative for supported modes, case IDs and harnesses. A listed
suite is not necessarily admitted by the common scheduler. In particular, BEAM,
the reference QA runners and direct curated runners retain their own scheduling
and configuration. Embedding matrices and packaged-delivery readiness remain
explicit native commands, not scored common-scheduler suites.

## Common Configuration

Configuration is strict, schema-versioned JSON. Unknown keys and unsupported
mode/profile combinations fail. Paths resolve relative to the config file.
Keep resolved plans, source data and run outputs outside version control.
The examples below assume you save the config as `.benchmark-runs/benchmark.json`
in the ignored directory at the checkout root. Its `./results` path therefore
resolves to `.benchmark-runs/results`. Create the directory before saving the
config. Files outside the checkout are also suitable.

This minimal config runs deterministic invariants without a model:

```json
{
  "schema_version": 1,
  "output_directory": "./results",
  "limits": { "max_tasks": 1, "max_total_model_sessions": 2 },
  "profiles": {},
  "benchmarks": [{ "suite": "general-memory", "repeats": 1 }]
}
```

A live behavior selection additionally needs a prepared controlled runtime and
independently enrolled benchmark grants. The grant IDs below are logical role
bindings, not secret values:

```json
{
  "schema_version": 1,
  "task_hardware": "cpu-only",
  "output_directory": "./results",
  "execution": {
    "kind": "docker",
    "runtime_manifest": "./runtime-manifest.json",
    "auth_grants": { "codex": ["benchmark-coding", "benchmark-helper"] }
  },
  "limits": {
    "max_tasks": 1,
    "max_total_model_sessions": 2,
    "max_sessions_per_harness": { "codex": 2 }
  },
  "profiles": {
    "caller": { "harness": "codex", "model": "gpt-6-luna", "reasoning": "low" }
  },
  "benchmarks": [
    {
      "suite": "async-recall",
      "mode": "live",
      "profiles": ["caller"],
      "repeats": 1,
      "options": {
        "guidance": "tools-only",
        "judge-model": "gpt-6-luna",
        "judge-reasoning-effort": "medium"
      }
    }
  ]
}
```

Runtime packaging and enrollment prerequisites are described in
[the runtime guide](../packages/evals/runtime/README.md). New live measurements
use `execution.kind: "docker"`; `"host-diagnostic"` explicitly labels a weaker,
non-clean diagnostic. Version output alone is not runtime readiness: verify an
allowed native command and rejected writes to an outer-writable fixture before
measuring subjects. An incompatible runtime invalidates setup, not model quality.

Use `cases` to narrow supported native case IDs, `profiles` for model/effort
variants, and `repeats` for repeated observations. Review the expanded work units
in the plan. Behavior suites require `guidance: "tools-only"` or
`"koed-standard"`; compare these as separate conditions.

## Plan, Run And Recover

```bash
pnpm benchmark plan --config .benchmark-runs/benchmark.json --output .benchmark-runs/plan.json
pnpm benchmark run --plan .benchmark-runs/plan.json --confirm-paid-run --progress plain
pnpm benchmark report --run <run-directory>
pnpm benchmark results --root .benchmark-runs/results --json
pnpm benchmark resume --run <run-directory> --confirm-paid-run
```

A non-ignored output inside the checkout changes the source fingerprint,
even when it is just the plan itself. A saved plan binds the resolved
configuration, consumed inputs, source revision,
local source fingerprint and compiled outputs. Execution and resume verify that
identity. Changing a dataset, prompt, model, scoring policy or runtime requires a
new reviewed plan, not a resume of the old experiment.

Agree the cohort, roles, repeat count, timeouts and spend limits before live
execution. Common paid jobs require `--confirm-paid-run`. A selection may set
`estimated_cost_usd_per_job`; the planner multiplies it by expanded jobs. A finite
`limits.max_estimated_cost_usd` blocks unknown estimates. These are admission
estimates, not provider billing caps. Native replay also applies its own bounds.
Subscription execution needs attempt and time limits even when an API-equivalent
cost estimate is available.

`--progress auto|plain|json` selects terminal display, stable logs or JSONL events.
Reservations and last-observed activity are labelled separately; there is no
invented ETA. Every planned unit remains visible, including blocked, cancelled,
failed and unavailable outcomes.

Completed units are not repeated on resume. An interrupted started unit with an
uncertain outcome blocks automatic rerolling and can block queued work. Reconcile
surviving native processes and task containers first. SIGINT/SIGTERM stop new
admissions and terminate owned process groups; cleanup uncertainty requires
Operator reconciliation rather than assuming a process exit removed containers.
During startup the service owner cleans up any partial setup. After launch,
the job stops its adapter before removing services and their network. Resuming
without payment confirmation leaves eligible paid work paused or queued.

Subscription allowance is separate from cost estimates. Set
`subscription_quota.reserve_percent` to a value from 0 inclusive to 100 exclusive
to leave admission headroom; independent
authorities do not imply independent quotas. Confirmed exhaustion pauses affected
work and preserves completed results. Resume after the reported reset. If no
reset time was available, confirm restored allowance before adding
`--acknowledge-unknown-quota-reset`. There is no automatic model substitution or
API billing fallback.

## Roles And Concurrency

`max_tasks` bounds outer jobs; `max_total_model_sessions` and optional
`max_sessions_per_harness` also bound nested model roles. A coding job plus its
Memory Answer helper is not one model session. Reservations bound capacity, not
measured inference activity or billable request counts.

Controlled replay uses native concurrency one per controller, with one coding
role and, for product replay, one serialized Codex helper role. Independent
controllers may overlap when their role authorities and global capacity permit.
A replay selection can bind logical roles explicitly:

```json
{
  "auth_roles": { "coding": "benchmark-coding", "helpers": "benchmark-helper" }
}
```

The coding role must match its harness; the helper role belongs to the Codex
pool and must differ from coding. Cold replay and qualification need only the
coding role. Shared authorities normally serialize controllers. Static Claude
coding grants alone support explicitly matched bounded read-only sharing
declarations; Codex authorities do not. This does not increase subscription quota.

Candidate, helper, LCM generator and judge profiles are independent. Do not pass
a Claude model to a Codex worker or infer equal compute from matching effort
labels. Mixed-harness quality jobs reserve both candidate and Codex judge roles,
even when phases run sequentially.

## Quality And Diagnostics

Live tool-choice, async-recall, retrieval-success and LCM generation use the
shared source-grounded semantic judge by default. Configure `judge-model`,
`judge-reasoning-effort`, and optionally `judge-threshold` in selection options.
`judge-codex` selects the judge executable, not its model. Non-Codex candidates
need an explicit Codex judge model.

Retrieval-success and LCM generation accept `subject-max-attempts` from 1 to 25;
set one for a single-attempt study. `deterministic-only: true` explicitly skips
semantic judging and is diagnostic-only. Exact source, schema, scope and tool
contracts remain hard gates that a judge cannot override. External official
verifiers remain authoritative, with any added LLM assessment separate.

```bash
pnpm benchmark report --run <run-directory> --rescore
pnpm benchmark report --native <native-report.json> --output <new-directory>
```

`--rescore` reparses retained native artifacts without model calls into a separate
analysis directory. It does not overwrite original observations. Native-report
export creates a hash-bound reporting view for BEAM or reference QA; it does not
rescore answers or independently validate methodology. Process exit zero is not
a quality score. Missing rewards, usage and judgments stay unavailable, not zero.

## Terminal-Bench Replay

```bash
pnpm benchmark terminal-bench setup --config packages/evals/examples/terminal-bench-4-setup.json
pnpm benchmark corpus audit --root <source-corpus-directory> --expected-tasks 20
pnpm benchmark plan --config packages/evals/examples/terminal-bench-4-memory.json
```

The shipped source, memory, qualification and campaign examples are schema
templates, not runnable datasets or approved campaigns. Replace placeholder pins
with verified dataset, task, image, runtime, toolchain and source identities.
Setup inspection does not run models. Corpus audit checks retained schema,
attestations and sanitized reconstruction; it does not rerun hidden verifiers or
validate a physical database archive.

Replay selections use `suite: "experience-replay"`, `mode: "run"` and `config`
pointing to the native replay configuration. That file owns fixed coding/helper
profiles and native budgets; outer profiles must not override them. Supported
protocols include `causal`, `product-path-proof`, `oracle-seeded-proof`,
`oracle-repeated-study`, `oracle-qualify`, `oracle-campaign` and `cold-baseline`.
Their preconditions differ. Use the full-profile qualification/campaign or causal
paths for TB4, not TB3's single-artifact repeated-study fixture.

A cold selection uses `options.protocol: "cold-baseline"`, optionally
`baseline-repeats` from 1 to 100 and `baseline-task-digests`. It runs coding and
official grading without Memory preparation, retrieval or a judge. Keep task
assets and coding settings matched to a later memory comparison. A successful
source-generation attempt is not the no-memory baseline.

Terminal-Bench defaults to CPU-only, excluding GPU-dependent agent or verifier
tasks before preparation. Use `--include-gpu` when planning, or
`task_hardware: "all"`, to opt in; `--cpu-only` overrides the common file.
Saved plans freeze hardware policy, so neither flag belongs on `run --plan` or
`resume`. Hardware opt-in does not provision a GPU or establish compatibility.
Selected subsets are not full-suite or leaderboard scores.

For source qualification, native setup, task caches, model policies and corpus
reuse, follow [Experience Replay](experience-replay-benchmark.md). Source
generation and evaluation are separate approvals and accounting phases.

## Reference And Curated Commands

```bash
pnpm benchmark beam --config ./beam.json --plan
pnpm benchmark longmemeval --config ./longmemeval.json --mode qa --plan
pnpm benchmark longmemeval --config ./retrieval.json --mode retrieval --plan
pnpm benchmark memoryagentbench --config ./memoryagentbench.json --plan
```

These commands use their own native configurations, not the common config schema.
Remove `--plan` only after agreeing model usage; those direct commands do not
accept the common `--confirm-paid-run` flag. They support
`--resume <run-directory>` with the same config. Preserve questions, gold answers
and rubric labels outside prepared Memory. Expanded cohorts require their
explicit frozen selection rather than silently changing the pilot.

LongMemEval retrieval supports `koed-api` for production source-stage diagnostics
and `rankings-file` for imported session rankings. Imported rankings need no
model or service run; producer declarations are not independently verified merely
by hashing the export. Report session recallAny, recallAll and nDCG separately
from QA. Different chunk/session budgets prevent equal-cutoff quality claims.

Curated workflows in this manual use captured **User evidence only**. Do not
enable attributed Agent-note policies or treat Agent suggestions as User facts.
Evaluation questions and labels never enter proposal inputs.

```bash
pnpm benchmark curated-comparison --reference-plan ./reference.json
pnpm benchmark curated-comparison --config ./curated.json --confirm-paid-run
pnpm benchmark curated-comparison --report <run-directory>
pnpm benchmark curated-intake-wording --config ./wording.json --confirm-paid-run
pnpm benchmark curated-rapid --config ./rapid.json --plan
```

The paired comparison config supplies `reference_config`, `output_directory`,
`mempalace_python` and `mempalace_cache_directory`; optional `question_ids`
narrows listed cases. It compares reviewed Curated Memory search with native
MemPalace mining/search using matched reader and judge profiles, not full
mixed-source Memory Answer behavior. Intake wording compares held-out tool-call
and review coverage, not retrieval.

Rapid config uses the reference schema with `benchmark: "curated-rapid"`,
`rapid_panel: "development"` or `"heldout"`, `arms: ["koed-curated-only"]`,
and `dataset_directory: "."`. Pin reader, helper, judge, proposer and reviewer
profiles. Use `curated_replay.proposer_policy: "reviewed"` and treatment
`"current"` for the reviewed control. Curated-only Recall disables transcript
and LCM fallback; it must not be reported as normal combined Recall.

## Reporting And Cleanup

Preserve setup identities, raw grades and failed attempts. Compare the same
cohort, instructions, evidence, context budget and scoring policy. Do not pool
different model/effort arms or invent independent sample sizes from correlated
questions and repeats. A completed Memory Answer may contain fallback or no
relevant evidence; completion alone proves neither delivery quality nor accuracy.

Separate coding, helper, LCM, judge and source-preparation usage. Provider token
counters have different semantics; avoid duplicate stream/terminal totals.
API-equivalent costs use a frozen rate card, not subscription charges. Missing
coverage makes all-in cost unknown. Report preparation and amortization explicitly.

After runs, inspect ownership before removing disposable containers, images or
build cache. Use exact identities or task labels, never global pruning. Preserve
persistent data and unrelated resources, especially Opensprite resources.
Cleanup uncertainty blocks further work until reconciled. Raw datasets, database
snapshots and native logs are not public report attachments.
