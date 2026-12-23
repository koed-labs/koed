# Experience Replay Benchmark

The Experience Replay benchmark measures whether relevant prior AI Client
experience improves later Terminal-Bench 3.0 task performance. It is not a
standard Terminal-Bench leaderboard run: the relevant condition deliberately
receives a sanitized, pre-verifier trajectory from an earlier attempt on the
same task.

## Start Here

The benchmark coordinator currently requires a Linux host. Native Linux, WSL,
and Linux containers are supported. Native macOS and Windows hosts are not yet
supported. Running only the Terminal-Bench task containers through Docker
Desktop does not make a macOS coordinator compatible because the run lease,
telemetry, and local Codex bridge still execute on the host. macOS support can
be added later when those host-side boundaries have cross-platform
implementations and equivalent safety tests. Artifact-only report, sanitize,
and campaign-merge commands remain portable.

Choose the smallest workflow that answers the question you are testing:

| Goal                                           | Workflow                              | Model work                                         | Corpus                            |
| ---------------------------------------------- | ------------------------------------- | -------------------------------------------------- | --------------------------------- |
| Verify orchestration without model calls       | Deterministic smoke                   | None                                               | Generated fixture                 |
| Verify real Codex, Harbor and Koed integration | Product-path proof                    | Luna low, six top-level attempts                   | Generated during the run          |
| Verify one successful experience can be reused | One-task oracle campaign              | Luna high qualification, then one Luna high replay | Private and reusable              |
| Measure stochastic behavior on one task        | Repeated study                        | Runtime-selected 1-100 matched repeats             | Reuses an existing private corpus |
| Measure a fixed subset                         | Oracle campaign shard                 | One Luna high replay per selected task             | One qualified entry per task      |
| Run the complete benchmark protocol            | `quick`, `standard` or `full` profile | Profile-defined four-condition runs                | Generated source trajectories     |

For a first checkout, run the deterministic smoke. For the smallest meaningful
model-backed test, qualify one task and run a one-task oracle campaign. Do not
start with all 74 tasks.

## Private Data And Cache

Keep the configuration, qualification manifest, campaign definition, oracle
material, corpus collection, prepared database cache and run output outside the
repository. They may contain credentials, local paths, source trajectories or
other private data. The benchmark rejects in-repository corpus and campaign
paths and requires private manifests to use mode `0600`; corpus directories use
mode `0700`.

The repository contains only the harness, pinned public task metadata and
deterministic test fixtures. A new operator generates their own corpus once.
Subsequent runs reuse the content-addressed corpus. Prepared database reuse
without a portable archive requires the original PostgreSQL cluster to
remain available. On interrupted controlled-container runs, resume restores
the frozen archive when the temporary database no longer exists. It verifies
the archive, identity, and original preparation receipt before provisioning
any new replay. A missing or mismatched archive is reported as an error;
resume does not regenerate the corpus or confuse a stale quota marker with
a new interruption.

### Private Evidence Reference Diagnostics

For an isolated replay only, set `MEMORY_ANSWER_EVIDENCE_REFERENCE_AUDIT=1`
to record bounded reference metadata. Additionally setting
`KOED_EXPERIENCE_REPLAY_REJECTED_CANDIDATE_AUDIT=1` permits capture of rejected
answers, which can contain private text. Both options default off. Treat the
temporary database, prepared archives and private output as sensitive; never
use these settings for a shared deployment or publish the audit files.
Ordinary citation failure diagnostics describe the mismatch without source text.

Replay requests create-only registration of each native Conversation.
The API checks for an existing identity under the same lock as capture,
including when the existing Conversation is not yet searchable. On collision,
replay fails instead of updating or adopting that Conversation.

Recorded replays automatically retain bounded, numeric Memory Answer budget
receipts under `private/memory-budget-receipts/` before temporary database
cleanup. They reuse the existing authorized question read, without extra API
or model calls. Receipts contain configured, consumed and remaining limits,
exhausted-budget flags, and delivered/omitted expansion counts; unavailable
values remain unknown. They contain no question, source text or raw errors.
Directories use `0700`, files use create-only `0600`, and question bindings
are hashed. Keep these artifacts outside Git and public reports.

Sanitized call diagnostics expose only `budgetReceipt`: `captured`,
`incomplete` or `unavailable`. Missing or unwritable receipts reduce diagnostic
coverage, not the native verifier grade or the original worker outcome.

Recorded replay telemetry also counts asynchronous Memory Answers still
uncollected at the end of an attempt. A pending reply does not clear the
count; a terminal collection or acknowledged cancellation does. The count
contains no task IDs and does not affect grading.

When the official verifier writes a standard pytest failure or error name,
the Harbor runner can preserve its category and a hash of that name from a
bounded log tail. It does not publish verifier output, make it available to
the AI Client, or use it to change a grade. No diagnostic does not mean no
failure: some verifiers emit only a score or no recognizable test name.

Trusted local diagnostic scripts can use a recorded replay handle's optional
`withObservation` callback to run work while those same normal observers are
registered. It supplies the existing bridge connection only; activation
still requires the handle's ordinary credential activation operation.
The callback does not launch Harbor or a model. Registration is scoped to
the operation, cleaned up on success or failure, and rejects overlapping
operations for the same attempt. Cold baselines do not expose this hook.

## First-Time Setup

From a clean checkout of the exact commit being evaluated:

```bash
pnpm install
pnpm --filter @koed-labs/evals eval:experience-replay:harbor:test
pnpm --filter @koed-labs/evals build
```

Recorded runs additionally require:

- Docker with enough free disk for the selected task images and run artifacts.
- `uv`, used with the locked Harbor `0.21.0` environment in
  `packages/evals/src/experience-replay/harbor`.
- PostgreSQL 17 with pgvector. The harness creates and removes isolated
  databases; never point it at a database containing valuable data.
- A private OCI registry reachable by the local Docker daemon.
- A healthy Koed Embedding Service whose Qwen model identity and artifact hash
  match the resolved configuration.
- The exact `codex` and `codex-code-mode-host` binaries recorded in the
  configuration.
- For source qualification and Memory replay, `llama-tokenize` and the embedding
  GGUF, with their SHA-256 digests pinned in the resolved configuration. Cold
  baselines and deterministic smoke do not need this tokenizer.
- Either an OpenAI API key or a local Codex subscription login. Subscription
  mode is the cheapest normal local path and does not issue paid API requests.

The deterministic smoke needs only PostgreSQL/pgvector; it does not need
Docker task execution, Codex authentication, the registry or the live
Embedding Service.

Set the common database environment once:

```bash
export KOED_EXPERIENCE_REPLAY_POSTGRES_ADMIN_URL=postgresql://127.0.0.1:5432/postgres
export KOED_EXPERIENCE_REPLAY_POSTGRES_USER=koed
export KOED_EXPERIENCE_REPLAY_POSTGRES_PASSWORD='<local test password>'
```

For a subscription-backed recorded run, configure the exact local toolchain
and private authentication source:

```bash
export MEMORY_CODEX_APP_SERVER_BINARY="$(command -v codex)"
export KOED_EXPERIENCE_REPLAY_HARBOR_UV_BINARY="$(command -v uv)"
export KOED_EXPERIENCE_REPLAY_DOCKER_BINARY="$(command -v docker)"
export KOED_EXPERIENCE_REPLAY_OCI_REGISTRY='127.0.0.1:5000/koed-benchmarks'
export KOED_EXPERIENCE_REPLAY_HOST_CODEX_BINARY="$(readlink -f "$(command -v codex)")"
export KOED_EXPERIENCE_REPLAY_CONTAINER_CODEX_BINARY="$KOED_EXPERIENCE_REPLAY_HOST_CODEX_BINARY"
export KOED_EXPERIENCE_REPLAY_CODEX_AUTH_JSON_PATH="$HOME/.codex/auth.json"
export KOED_EXPERIENCE_REPLAY_EMBEDDING_URL='http://127.0.0.1:3801'
export KOED_EXPERIENCE_REPLAY_EMBEDDING_TOKEN='<local benchmark token>'
export KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY="$(readlink -f "$(command -v llama-tokenize)")"
export KOED_EXPERIENCE_REPLAY_TOKENIZER_MODEL_PATH='<absolute canonical path to the pinned embedding GGUF>'
```

Locate `codex-code-mode-host` from the same standalone Codex release as the
configured `codex` binary. Hash both binaries and the embedding GGUF with
`sha256sum`; record those exact values in the resolved configuration. Do not
copy hashes from another machine or an older run.

Controlled container product runs select the helper app-server executable from
`runtime.binaries.codex.path` in the pinned container profile, overriding any
host `MEMORY_CODEX_APP_SERVER_BINARY`. Recorded product workers retain explicitly
selected `MEMORY_ANSWER_MAX_ATTEMPTS` and `MEMORY_LCM_SUMMARY_MAX_ATTEMPTS`; the
latter also controls the title worker. Both retain their existing default of two
when absent. This forwards only these retry controls, not arbitrary host worker
settings or credentials.

For a new TB4 comparison, configure the Memory Answer helper independently of
the coding Agent. The Memory example uses `gpt-6-luna/high`; a Luna coding
baseline can use `gpt-6-luna/max`. A public coding-Agent score does not establish
the helper's optimal reasoning level. Retain the normal two worker attempts
unless a separately labelled protocol deliberately tests another setting.
Changing helper effort, worker prompts or retrieval behavior requires a new
resolved configuration and runtime binding; preserve earlier results rather
than silently pooling them into the corrected baseline.

In controlled Docker replay, the bridge maps the exact container Project alias
`/app` to that trial's canonical imported Project. Omitted Project filters use
the same canonical cwd. Other explicit Project identifiers and Session/time
restrictions are preserved; this mapping does not make recall global or share
evidence between trials. Outside controlled Docker replay, `/app` remains an
ordinary explicit Project path.

Every benchmark API child, including template preparation and replay clones,
receives a fresh private `0700` Koed home instead of the Operator's home. The
process owner removes it after confirmed child exit; uncertain termination
retains the private home for scoped cleanup. Benchmark Local AI Runtime instances
disable automatic Codex, Claude and Pi transcript watchers and historical import,
even when the caller enables them. Normal product defaults are unchanged.
Capability discovery also uses only a registry path under that private home,
never a caller-supplied host registry.
API startup reports only finite failure categories, never exception paths,
transcripts or credentials. Host packaging must verify required native modules
(including Linux `node-pty`) and actual API readiness, not only TypeScript builds
or dependency-factory construction.
The API cleanup scope budgets both bounded close phases (graceful wait and
forced-exit confirmation) plus private-home cleanup margin. A confirmed forced
exit remains explicit in the API attestation; unconfirmed termination still
fails cleanup rather than being accepted at the graceful-wait deadline.

Set `embedding.tokenizer_binary_sha256` to the actual `llama-tokenize` digest;
`embedding.artifact_sha256` pins the GGUF. The tokenizer paths are operational
environment values, while the expected digests belong to the frozen run
configuration. An optional `KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY_SHA256`
environment value must match the configuration and cannot override it. Missing,
changed or invalid assets fail before starting the coding Agent. Older saved
configurations remain readable, but new recorded non-cold execution requires the
tokenizer binary pin.

Source sanitation uses actual GGUF token IDs, not character estimates or a
fallback encoding. It preserves raw whitespace and uses no added beginning token,
with special tokens parsed. These are per-text-field source-size counts, not
provider-billed usage or a claim that the entire trajectory fits one context
window. Embedding-service prefixes, chunking and measured embedding usage remain
separate. Native model usage remains the authority for coding/helper token totals.

The canonical sanitizer first validates structure, redaction and the capture
cutoff, then obtains exact counts asynchronously and validates the same frozen
input again against its token budget. Only the final result is published. A
bounded cache avoids repeated counts; process startup and vocabulary loading are
recorded as preparation overhead, not coding-Agent or verifier latency. The CLI
implementation loads its vocabulary for each uncached text, so preparing a large
corpus can take additional time.

### Public Source Tests

Qualification tasks may supply `public_test_path_policy` only after reviewing
the task package and pinned agent/verifier images. Its versioned fields are
`schemaVersion`, `taskDigest`, `agentImage`, `verifierImage`, `publicAgentRoot`,
`publicTestRoots` and `review`; the authoritative schema is
`packages/evals/src/experience-replay/source-path-policy.ts`. Use immutable image
references, canonical absolute roots and the exact selected task digest. This
explicit Operator review assertion is not a runtime filesystem or symlink proof.

The policy permits reviewed public application tests in a pre-verifier source
capture. It does not permit hidden `/tests` inputs, private/reference solutions,
verifier logs, ambiguous relative paths or traversal. The native agent/verifier
isolation and attested capture cutoff remain mandatory, including when a verifier
later installs its own files under a public-looking path. Without a policy the
conservative path restrictions apply. Policy and exact-tokenizer identities are
retained in the corpus and checked on import/reuse; do not edit them to repair a
failed artifact or add exceptions based on model output.

An optional `captureAudit` is a narrower, capture-specific Operator assertion for
reviewed public-path occurrences that the conservative lexical check cannot
classify (including a path followed by a literal encoded newline, a numeric
compiler location such as `file.cc:214:9`, or an explicitly reviewed relative
path). Numeric locations must end at a complete diagnostic boundary; they do not
permit appended path material. Ordinary prose words such as "verifier" or
"private" beside an audited path are not themselves paths; actual sensitive
paths, credential filenames, traversal and encoded path construction remain
rejected. The audit does not exempt the rest of the containing string. It binds a
review nonce, original raw capture SHA-256,
task and immutable images, and each retained string's original JSON pointer,
UTF-8 SHA-256, UTF-16 lexeme offset, exact path lexeme and canonical public path.
The canonical path must be equal to or below a reviewed public test root.
Review the actual public filesystem, image working directory, absence of
verifier mounts and relevant file/CWD/symlink operations independently; model
tool parameters alone are not proof. This remains an Operator assertion, not
semantic proof of arbitrary task-authored code.

Admission validates all approved pointers against the original parsed capture
before using any exception. Original bytes and retained strings are never
rewritten. Approval cannot cover a substring of a larger path, traversal,
Windows separators, Unicode/hex path escapes, credentials, hidden/private paths,
solutions or verifier logs. Other unapproved test paths remain denied. The
policy SHA and separate capture-audit SHA are retained and checked in artifact
provenance. Pointers identify original capture locations; existing trusted
step-only corpus projections can reanchor only an unchanged whole string at the
same complete field/pointer suffix and exact span. They cannot authorize a new
raw capture or a changed string. Keep case-specific review receipts private;
never edit an old capture, cutoff, reward or source ledger to apply this review.
CLI imports preserve this complete original source policy, including its audit,
when validating the artifact's expected identity. The separate replay policy
below is never substituted into source import identity.

New replay captures use a separate immutable policy containing only the reviewed
absolute public roots and task/image bindings. A source's `captureAudit` is not
reused for replay admission: its exceptions authorize only the original source
capture. Replay sanitization and semantic judging otherwise retain their normal
behavior, and unreviewed relative or escaped test paths can still be rejected.
Cold baselines and oracle campaigns have no trajectory comparisons and report
native verifier outcomes. Their target captures stay private and retain native
freeze/identity validation; they are not normalized or tokenized as Memory
sources. Source admission and all judged replay modes still use strict
sanitization. This does not permit publishing raw target captures.

## Resolved Configuration

Every command receives one private resolved configuration. Use
`packages/evals/src/experience-replay/fixtures/smoke.config.json` as the field
shape and `packages/evals/src/experience-replay/core/config.ts` as the
authoritative schema.

For the smallest real one-task campaign, the configuration must use:

- profile `full` with explicit concurrency;
- GPT-5.6 Luna high for the coding agent, Memory Answer, LCM summary and
  session-title workers;
- GPT-5.6 Luna medium for the trajectory judge;
- the production prompt and output-schema versions currently declared by the
  respective Koed workers;
- the exact Codex version and binary hashes from this machine;
- the healthy Embedding Service's model, tokenizer, transform, dimensions and
  artifact hash;
- an immutable price-table version and digest, even in subscription mode, so
  API-equivalent cost remains comparable;
- explicit timeouts, token/call limits, disk estimates, concurrency and cost
  admission limits; and
- an absolute output directory outside the repository.

Run `preflight` after any configuration change. It is the authoritative check
for model policy, binary identity, task pins, image provenance, disk capacity,
credentials, provider limits and service health. Do not weaken the
configuration merely to bypass a preflight failure.

## Smallest Real Luna Run

The following path proves corpus generation, normal Koed ingestion,
Projection, LCM, Qwen embedding, `memory_answer` and replay with one task.

1. Select a task and read its pinned digest:

```bash
task_name='terminal-bench/<task-name>'
task_digest="$(jq -r --arg name "$task_name" \
  '.tasks[] | select(.name == $name) | .task_digest' \
  packages/evals/src/experience-replay/fixtures/tb3-v3.0.0.json)"
test -n "$task_digest" && test "$task_digest" != null
```

2. Create private working paths outside the checkout:

```bash
private_root="$(mktemp -d "$HOME/koed-experience-replay-XXXXXX")"
chmod 700 "$private_root"
corpus_dir="$private_root/corpus"
mkdir -m 700 "$corpus_dir"
qualification_manifest="$private_root/qualification.json"
campaign_manifest="$private_root/campaign.json"
config="$private_root/luna-high.json"
```

3. Write the resolved full-profile configuration described above to `$config`.
   Give it a new absolute `output_dir` for each qualification or campaign run.

4. Create a qualification manifest containing concise implementation guidance.
   The guidance may use a pinned public reference implementation, but must not
   contain hidden tests, verifier output or private verifier/cache paths:

```bash
jq -n --arg digest "$task_digest" --arg brief '<implementation guidance>' '{
  schema_version: "koed-oracle-qualification-manifest-v1",
  tasks: [{
    task_digest: $digest,
    oracle_brief: $brief,
    maximum_attempts: 3
  }]
}' > "$qualification_manifest"
chmod 600 "$qualification_manifest"
```

5. Qualify and cache one successful source experience:

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config "$config" --codex-subscription \
  --oracle-qualify \
  --oracle-qualification-manifest "$qualification_manifest" \
  --oracle-corpus "$corpus_dir"
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config "$config" --codex-subscription \
  --oracle-qualify \
  --oracle-qualification-manifest "$qualification_manifest" \
  --oracle-corpus "$corpus_dir"
```

6. Create a one-task campaign definition:

```bash
jq -n --arg digest "$task_digest" '{
  schema_version: "koed-oracle-campaign-definition-v1",
  campaign_id: "one-task-luna-high",
  task_universe_digests: [$digest],
  shard_id: "one-task",
  shard_task_digests: [$digest],
  reference_score: 0
}' > "$campaign_manifest"
chmod 600 "$campaign_manifest"
```

7. Change only the configuration's `output_dir`, then preflight and run the
   replay. Do not change the frozen model, prompt, corpus or task policy between
   preflight and run:

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config "$config" --codex-subscription \
  --oracle-campaign \
  --oracle-campaign-manifest "$campaign_manifest" \
  --oracle-corpus "$corpus_dir"
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config "$config" --codex-subscription \
  --oracle-campaign \
  --oracle-campaign-manifest "$campaign_manifest" \
  --oracle-corpus "$corpus_dir"
```

The first campaign run prepares and caches the complete one-task database. A
later run with the same materialization identity reuses that cache. Changing
only coding-agent or Memory Answer settings does not force LCM or embedding
preparation to run again, but creates a different recorded protocol where
required.

Template preparation organizes imported source Conversations into native Personal
Projects using the existing membership operations. Historical source Git and
Folder context stays unresolved rather than being fabricated from a benchmark
directory. Authenticated readiness checks use the canonical Project selection.
Each replay clone creates its own caller Conversation, includes it in the
selected Project, and verifies its canonical membership before MCP recall.
The caller does not impersonate an imported source Conversation. Existing
templates without this membership must be prepared again; the raw source corpus
is reusable. Per-task isolation, original ATIF provenance and explicit Global
recall remain unchanged.

Recorded Codex calls bind the actual native Conversation ID from MCP request
metadata. Before dispatch, the host registers that Conversation through the
existing Session and Project membership APIs, verifies its owner and fixed trial
Project, and supplies the matching native reference in request-local context.
Imported source Conversations and synthetic placeholders cannot be taken over.
Concurrent native child Conversations register independently in the same trial
Project. Native metadata remains intact, and production checks still reject
conflicting model-supplied context. MCP transport Session IDs are not native
Conversation identities.

This is replay-only context setup after cloning, not transcript capture or a
change to prepared Memory. A transport-only fix outside the materialization
inputs can reuse an otherwise identical ready template. Live validation must
include native Codex metadata; a deterministic client that omits it does not
qualify that integration.

Immutable task and verifier images already present locally are inspected and
validated against their exact repository digest and image ID without another
registry pull. Missing images are pulled and then validated through the same
attestation path. Docker errors, malformed inventory, and identity mismatches
fail closed; a cached image does not bypass provenance checks.

## Scale Up

To move from one task to a subset:

1. Add each selected task and its digest to the private qualification manifest.
2. Qualify until every selected task has one passing corpus entry.
3. Put the same complete digest list in `task_universe_digests`.
4. Put the tasks for the current execution block in `shard_task_digests`.
5. Run each shard against the same complete corpus and frozen protocol.
6. Merge non-overlapping shards with `campaign-merge`.

The full campaign uses all 74 tasks from `tb3-v3.0.0.json`. Generate the
complete corpus before measured replay so every shard searches an identically
sized Memory. Qualification may run different tasks concurrently, but attempts
for one task remain serial. Campaign replay may use the explicitly configured
concurrency after the shared prepared database exists.

## Boundaries

- Harbor `0.21.0` is a locked benchmark-only Python dependency. It is not a
  Koed product runtime dependency.
- Koed Memory is populated through canonical Conversation Item ingestion,
  Projection, capture policy and the Embedding Service. Direct database seeding
  is not a valid benchmark path.
- Recall uses the production MCP Server, `memory_answer`, Local AI Runtime and
  AI Client synthesis contracts.
- The benchmark is a Koed-adapted Terminal-Bench evaluation, not an official
  leaderboard submission. Every source and replay replaces the task corpus's
  exact final prohibition on online solutions or task-specific hints with
  `Do not use online solutions. You may use Koed memory.` This keeps network
  cheating prohibited without misclassifying the User's local Koed Memory as
  an external hint. The runner fails closed when the expected sentence is
  absent or duplicated, leaves the pinned task cache unchanged, and records
  both instruction digests.
- Every source and replay is one isolated Harbor trial with a fresh AI Client
  home. The transcript watcher is disabled.
- The runner consumes the exact digest-qualified task image approved by
  preflight. Mutable image references are rejected and the image is re-inspected
  before each recorded trial.
- Raw trajectories, databases, MCP configuration and logs are sensitive local
  artifacts. The harness never uploads them.

## Four-Condition Profiles

- `smoke`: deterministic two-task orchestration check; no paid credentials or
  external network calls.
- `quick`: fixed 12-task CPU subset; one replay per condition; directional and
  subset-specific only.
- `standard`: fixed 24-task CPU subset; two replays per condition.
- `full`: all 74 pinned tasks; three replays per condition.

`quick` and `standard` require the exact configured GPT-5.6 Luna low-reasoning
workflow and GPT-5.6 Luna medium reasoning for trajectory judging. The
deterministic `smoke` profile uses `deterministic-smoke` for its trajectory
judge. `full` requires explicit immutable model choices. Every configuration
must include the `trajectory_judge` worker and pin both its `prompt_version` and
`output_schema_version` to `experience-replay-trajectory-judge-v1`; full may
choose an explicit immutable judge model and reasoning effort. Every
model-driven profile requires an exact Codex binary identity, immutable task
and image digests, pricing for every configured model including the trajectory
judge, an explicit positive `timeouts.judge_seconds`, sufficient capacity, a
paid-cost stop and an external provider spending limit. No profile silently
falls back to smoke.

## Product-Path Proof

For the cheapest recorded integration check, use the dedicated product-path
proof. It uses the `quick` profile's GPT-5.6 Luna low-reasoning policy, but it
is not a quick-profile estimate. The immutable proof plan runs exactly two
pinned Terminal-Bench 3.0 source tasks, then replays one target once under each
of the cold, empty, placebo and relevant conditions. The second source is used
only as the placebo donor. This is six top-level coding-agent attempts in total:
two sources and four replays.

The proof fails closed unless the relevant replay completes `memory_answer`
successfully through the real product path. Its report identifies the execution
as `product_path_proof`, omits confidence claims and states that it is not a
benchmark estimate. For this proof only, the relevant replay is explicitly
required to make one `memory_answer` call before editing. Recorded benchmark
profiles retain normal intention-to-treat behavior and do not force tool use.

## Oracle-Seeded Product Proof

The oracle-seeded proof is a separate diagnostic for establishing whether a
known useful prior solution can be retrieved and reused. It does not alter the
natural four-condition benchmark. The corpus builder runs one pinned task once
with operator-supplied oracle material, requires that source to pass the
unchanged Terminal-Bench verifier, and derives three provenance-separated
Memory artifacts: guidance only, sanitized execution trace only, and both
together. Oracle material is normally a concise implementation brief. When a
known-success experience cannot otherwise be qualified, it may instead be the
exact implementation from a pinned public reference source. It must never
contain hidden tests or verifier output.

The target is then replayed once under six conditions: cold, empty, an
irrelevant distractor, guidance plus that distractor, trace plus that
distractor, and full experience plus that distractor. Relevant conditions must
retrieve evidence through the production Memory Answer path. The strictly
sanitized, verifier-qualified source and corpus are stored as an immutable
private artifact in an operator-selected directory outside the repository.
Corpus artifacts, raw trajectories, credentials and provider artifacts must
never be committed. The private corpus is canonical transcript input, not a
prebuilt database. Every run constructs a fresh isolated Koed database and
imports it through normal Conversation Item ingestion, Projection, embedding,
and Memory Answer paths. A single proof validates integration and provides only
a stochastic smoke signal; it is not evidence of efficacy.

Use a private oracle file containing either the concise implementation brief or
the explicitly pinned public reference implementation. Do not include hidden
tests or verifier output:

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config <resolved-quick-config.json> --codex-subscription \
  --oracle-seeded-proof --oracle-brief <brief.txt> \
  --oracle-corpus <absolute-private-corpus-directory>
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config <resolved-quick-config.json> --codex-subscription \
  --oracle-seeded-proof --oracle-brief <brief.txt> \
  --oracle-corpus <absolute-private-corpus-directory>
```

After the private corpus exists, the repeated calibration reuses it without
another source attempt. It runs a runtime-selected 1 to 100 matched repeats of
four arms: direct developer guidance without Koed, full successful experience
through Koed Memory, guidance-only Koed Memory, and an empty Koed baseline. The
default and recommended calibration count is 10; smaller counts are functional
or directional checks. The scheduler distributes attempts over a balanced
four-arm Williams design as evenly as the selected count permits. Every Koed
arm must use `memory_answer` successfully, but the tested agent chooses its
query, scope, response detail, and whether follow-up recall is useful.

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config <resolved-quick-config.json> --codex-subscription \
  --oracle-repeated-study --oracle-corpus <absolute-private-corpus-directory> \
  --oracle-repeats <1..100>
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config <resolved-quick-config.json> --codex-subscription \
  --oracle-repeated-study --oracle-corpus <absolute-private-corpus-directory> \
  --oracle-repeats <1..100>
```

This is a one-task stochastic calibration, not a Terminal-Bench score or an
estimate across tasks. The direct arm establishes whether the configured model
can use the known guidance at all. The full-experience arm separates retrieval
fidelity from the coding agent's ability to act on guidance alone. The quick
policy uses GPT-5.6 Luna low; an explicit full-profile calibration policy uses
GPT-5.6 Luna high for the coding agent and AI Client memory workflows, with
Luna medium retained for blind trajectory judging. Both policies reuse the same
corpus identity; corpus generation must not be repeated merely to change the
replay model.

## Oracle-Seeded Campaign

The campaign mode is a treatment-only challenge that asks how highly GPT-5.6
Luna high can score when Koed exposes one genuine successful prior transcript
for each task. It is separate from the four-condition causal benchmark and is
not eligible for official Terminal-Bench leaderboard submission. The first
campaign runs one `relevant_full` replay per task. Matched no-Memory controls
and additional repeats are separate future protocols and cannot be pooled with
that result.

Every selected task must have one private corpus artifact that passed the
unchanged task verifier. Corpus generation may give a preparation agent
privileged solution guidance and iterative verifier feedback. The evaluated
agent never receives that guidance directly. Its Terminal-Bench instruction
retains the prohibition on online solutions but removes the phrase prohibiting
task-specific hints, which could reasonably prohibit the User's own Memory.
No task text names Koed, requires a Memory call or prescribes how to call it.
The original and adapted instruction hashes are recorded.

Only arms exposing the Koed MCP server receive generic Koed guidance through
native Codex `developer_instructions` or Claude `--append-system-prompt`: use
Koed early when prior work could plausibly help,
ask focused follow-up questions when useful detail is missing, and skip Recall
for genuinely self-contained work. The agent may still solve the task however
it chooses. Cold baselines and source attempts without Koed receive no injected
Memory requirement; task-authored instructions remain unchanged. Existing
authorized source/product instructions precede the unchanged canonical guidance
in the native channel. Koed is not added to the task prompt or `AGENTS.md`, so
its delivery does not depend on cwd, project discovery or project-document limits.
The v4
instruction-adaptation attestation records original and adapted task instruction
hashes, task-authored and injected guidance hashes (or explicit absence), and the
actual installed `AGENTS.md` hash, native channel and effective instruction hash.
A native transport receipt is required before verifier acceptance: Codex's
effective config upload and launch home must agree; Claude's launch argv must
contain the exact literal append value. This proves supplied transport, not model
compliance. The same attestation is bound into the frozen trajectory manifest.
Source-capture admission validates both the existing v3 and native-transport v4
freeze attestations through their strict parsers; unsupported policies and
inconsistent instruction or capture identities remain rejected.
Legacy v2/v3 artifacts remain readable. This comparison measures Memory plus its
guidance against cold, not an independent guidance ablation. Any answer it requests is synthesized through Koed's normal
ingestion, Projection, Qwen embedding, semantic Recall and `memory_answer`
path. Each corpus is generated once, attested, cached under a private `0700`
collection directory and reused. Raw transcripts, oracle guidance and corpus
artifacts remain outside Git.

Create corpora from a private `0600` qualification manifest. Attempts for one
task are serial; different tasks may qualify concurrently. A failed verifier
result becomes feedback for the next bounded attempt. Unqualified and
infrastructure-failed tasks remain in the immutable private ledger and must not
be silently removed from a declared campaign.

Qualification normally uses GPT-5.6 Luna with high reasoning. A task that
remains unqualified after its bounded Luna attempts may be retried with the
explicitly pinned GPT-5.6 Sol `xhigh` fallback. The corpus attestation records
the qualification model and trajectory; measured campaign agents and AI Client
workers remain frozen to the campaign's Luna policy.

Oracle material must not name private cache or verifier paths from which it was
prepared. Those paths are rejected by the ATIF sanitizer and never become
reusable Memory. An exact implementation must identify its pinned public source
in the private corpus provenance.

```json
{
  "schema_version": "koed-oracle-qualification-manifest-v1",
  "tasks": [
    {
      "task_digest": "sha256:<digest>",
      "oracle_brief": "Private implementation guidance for the preparation agent.",
      "maximum_attempts": 3
    }
  ]
}
```

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config <resolved-full-config.json> --codex-subscription \
  --oracle-qualify \
  --oracle-qualification-manifest <absolute-private-0600-file> \
  --oracle-corpus <absolute-private-collection-directory>
```

The campaign freezes GPT-5.6 Luna high for the coding agent and AI Client
workers, Memory Answer prompt v9, the production MCP server-instruction and
tool-description versions, the full resolved configuration, dataset and image
pins, corpus policy, one-attempt treatment, seed and concurrency into a
content-addressed protocol. Material changes create a new protocol whose
results cannot be pooled. The campaign uses these production prompt owners
directly and has no benchmark-specific copies. Different tasks may run
concurrently, but work for one task is serialized.

The complete qualified corpus is imported once under one synthetic User, with
one Project per task. LCM and embedding preparation run once over that complete
state. Embedding preparation uses the Worker's production chunk validation and
replacement workflow, including the Embedding Service's advertised batch and
request-size limits. The resulting immutable database is content-addressed in
a private local cache outside the repository. Every measured attempt receives
an exact clone. Project-scoped recall uses the target task's Project; an explicit
Global recall can search the complete authorized corpus. Configured campaign
concurrency applies after this single frozen template is ready.

In controlled container execution, PostgreSQL storage is disposable and owned
by one outer job's controller. The prepared-template cache is separate durable
storage. `KOED_EXPERIENCE_REPLAY_CAMPAIGN_TEMPLATE_CACHE_DIR` selects a shared
private directory outside the repository; otherwise the existing cache under
`KOED_HOME` is used. It is never mounted into model processes.

The first controller prepares the complete corpus once. A kernel-backed,
cancellation-aware filesystem lock prevents another controller from repeating
that work. A validated PostgreSQL custom archive is published atomically before
its JSON commit marker, which binds its size, SHA-256 and materialization
identity. Later controllers restore it into fresh owned databases, verify the
original state and migration readiness, and freeze their local template before
admitting a replay. Export never unfreezes the original template. Restoring
does not repeat LCM or embedding work.

Cache directories require mode `0700`; archives, commit markers and lock files
require `0600`. Missing or corrupt archives and incompatible identities fail
closed. Older JSON-only handles require explicit migration; an arbitrary partial
database dump is not a ready cache entry. A failed export cannot publish a ready
marker, and loss of the PostgreSQL lock connection fences publication and aborts
active preparation work. The original error survives cleanup failures.

Prepared records identify whether state was created or reused and retain a stable
physical preparation ID derived from the original attestation. Restored native
usage is historical provenance, not a new model invocation: count that physical
preparation once, and report restore time separately. A cache hit incurs no new
LLM preparation cost. Historical runs with controller-local caches remain
separate configurations and may contain different derived summaries.

Source compatibility is strict by default. A recall-only repair can reuse an
immutable prepared artifact only through the explicit private
`KOED_EVAL_PREPARED_ARTIFACT_REUSE_RECEIPT` input. The receipt uses the
`koed-reviewed-prepared-artifact-reuse-v1` schema and must be an owned `0600`
regular file outside the source repository. Its review names the reviewer,
time and rationale, pins the original and current clean source commits and
materialization hashes, and enumerates the complete reviewed old/new Git blob
and file-mode manifest. Every listed change must be reviewed as non-materializing;
this is not automatic compatibility detection or permission to override a hash.
The loader recomputes both source recipes and verifies the exact complete diff.

The receipt also pins the original cache entry, archive digest and physical
preparation ID. All other identity inputs must match, including corpus,
migrations, LCM model/reasoning/prompts/schema and embedding configuration.
Reuse retains the original content identity, database and attestation unchanged;
it publishes no new-recipe alias. The prepared record separately reports the
current source and receipt digest in `preparationCache.compatibility`, with zero
new preparation cost and historical usage still attributed to the original
physical preparation. A dirty or mismatched source, missing artifact, corrupt
receipt/archive or changed non-source identity fails closed without regenerating
LCM or embeddings. Recorded execution resolves the canonical source root rather
than relying on the caller's working directory.

Recorded LCM workers publish private `preparation-lcm-usage/<id>.json` receipts
for each native prompt attempt that returns or throws. They retain measured
counters or explicit unknown usage, without prompts, source text or error prose.
Later summary, cancellation or readiness failures do not erase earlier recorded
usage. Failure to persist a receipt aborts preparation without another model
retry. A missing provider counter is not zero usage or proof of billing.

Completed dispatches also publish separate aggregate receipts before readiness.
Do not sum those aggregates with their constituent native-attempt records.
Neither receipt kind is a ready-template attestation. A process crash before
the native runner returns can still leave unknown usage; cache copies of
original usage remain historical provenance rather than new model work.

Preparation failures write immutable attempt-specific failure and cleanup
receipts, including a blocked preparation phase. The canonical cleanup receipt
reflects the latest attempt without removing earlier evidence. Setup failures
are not model grades; resume must revalidate the original run and cache bindings.

Preparation and cleanup receipts link bounded private failure diagnostics.
Only verified operational messages, error types and codes are retained; arbitrary
error prose, query parameters, source text, stacks and credentials are excluded.
Primary and cleanup failures remain separate. Repeated interrupt or termination
signals keep cancellation handlers active until asynchronous cleanup finishes.

Controlled PostgreSQL teardown records bounded private server-error and resource
diagnostics after verifying container ownership. They are not public metrics or
agent-mounted inputs. An unavailable container produces an unavailable record;
hard container exits may already have triggered automatic container removal, so
this hook cannot guarantee diagnostics for every exit. Failure to persist
diagnostics does not prevent other cleanup attempts.

Prepared-database identity covers the complete corpus collection, the tracked
production sources that materialize Conversation Items, Projection, LCM and
embeddings, the latest migration, LCM model/reasoning/prompt/schema/token
budget, and embedding model artifact/tokenizer/transform/dimensions. Coding
agent settings, task guidance and Memory Answer model or prompt settings do
not alter already-materialized rows and do not independently invalidate this
cache. Changes to tracked materialization sources conservatively invalidate it.
Full run provenance still records the exact Koed commit, and resume
still rejects a source-revision change.

Each run also requires a private `0600` campaign definition. The complete task
universe is identical across every shard. Only `shard_task_digests` and
`shard_id` vary. The supplied corpus collection must exactly cover the complete
task universe, so every shard starts from the same experienced-User database.

```json
{
  "schema_version": "koed-oracle-campaign-definition-v1",
  "campaign_id": "luna-v9-tb3",
  "task_universe_digests": ["sha256:<all pinned campaign tasks>"],
  "shard_id": "day-1",
  "shard_task_digests": ["sha256:<this run's tasks>"],
  "reference_score": 0.208
}
```

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config <resolved-full-config.json> --codex-subscription \
  --oracle-campaign \
  --oracle-campaign-manifest <absolute-private-0600-file> \
  --oracle-corpus <absolute-private-collection-directory>
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config <resolved-full-config.json> --codex-subscription \
  --oracle-campaign \
  --oracle-campaign-manifest <absolute-private-0600-file> \
  --oracle-corpus <absolute-private-collection-directory>
```

Each completion creates an immutable cumulative progress snapshot containing
pass rate, Wilson 95% interval, delta from the declared 20.8% reference,
qualified/pending corpus counts, elapsed time, tokens and API-equivalent cost.
Run separate task shards on different days with the exact same protocol. Merge
them through an explicit private manifest:

```json
{ "run_directories": ["/absolute/run-a", "/absolute/run-b"] }
```

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  campaign-merge --merge-manifest <manifest.json> \
  --output <absolute-new-merged-directory>
```

Merge rejects changed protocols, duplicate run inputs, overlapping task units,
inconsistent progress ledgers and modified corpus attestations. The pooled
report retains each run/shard identity and date so execution blocks remain
visible.

## Deterministic Smoke

The smoke submits a durable Memory Answer in each replay database. It uses
the completion's task ID to read the Evidence Bundle through
`memory_answer_evidence` and checks the source bodies against the expected
Memory for that trial. Bridge telemetry reads the retrieval summary from
`koed/memory-answer-retrieval` in MCP result `_meta`. Recorded runs can also
read worker metrics from persisted Memory Questions.

After completing the common PostgreSQL setup above, create a disposable output
directory and run the free orchestration check:

```bash
run_root="$(mktemp -d /tmp/koed-experience-replay-XXXXXX)"
jq --arg output "$run_root/run" '.output_dir = $output' \
  packages/evals/src/experience-replay/fixtures/smoke.config.json \
  > "$run_root/config.json"

pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config "$run_root/config.json"
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config "$run_root/config.json"
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  resume --run "$run_root/run"
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  report --run "$run_root/run"
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  sanitize --run "$run_root/run"
```

The smoke run must report `productPathExercised: true`, eight replay attempts
and zero failures. `sanitize` writes only `summary.json` and `summary.md` to a
separate `<run>.publication` directory.

## Recorded Runs

Recorded attempts preserve each pinned Terminal Bench task's authored agent and
verifier timeout. Koed does not replace those ceilings with campaign settings;
its outer Harbor watchdog uses the same task metadata plus bounded setup and
teardown allowances. The configured agent and verifier timeouts are explicit
short ceilings for deterministic smoke runs, while the agent timeout also bounds
the Memory Answer worker.

Use the common toolchain environment from First-Time Setup. API-key
authentication is the default mode; set `OPENAI_API_KEY` and distinct
`KOED_EXPERIENCE_REPLAY_HOST_CODEX_HOME` and
`KOED_EXPERIENCE_REPLAY_CONTAINER_CODEX_HOME` directories, then use
`--confirm-paid-run`. For local subscription execution, omit those three
variables, provide `KOED_EXPERIENCE_REPLAY_CODEX_AUTH_JSON_PATH`, and add
`--codex-subscription` to both preflight and run. Never combine the two modes.

The OCI registry must support pushes and digest-qualified pulls from the Docker
host. The Embedding Service model, dimensions and artifact hash must match the
resolved configuration. The locked Harbor Codex
adapter uploads the credential and the exact attested `codex` and
`codex-code-mode-host` binary pair into each ephemeral task container, while
each host-side worker gets a private credential copy in its disposable Codex
home. Credentials are never serialized into benchmark requests or reports and
are removed during trial teardown. Subscription mode is for trusted local
execution of the pinned corpus; API-key mode remains the default.

The benchmark bridge advertises `host.docker.internal` by default. If that
gateway does not reach the controller (for example, a controller running inside
WSL while Docker Desktop resolves the Windows host), set
`KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST` to a verified Docker-reachable
private IPv4 address of the controller. The override is a host only, without a
scheme or port; only canonical RFC1918 IPv4 addresses or `host.docker.internal`
are accepted, and blank or whitespace-containing values are rejected before
controlled runtime allocation. No address is discovered automatically. Verify
reachability from the same controlled container network: an unauthenticated
request to the bridge should return HTTP 401. Do not change credential or
network-policy boundaries to work around a route failure. Cold/source-only
runs do not use this setting or start a bridge. Before Codex starts, the task
container waits for
that bridge to become reachable so transient host-gateway startup does not
consume the MCP client's bounded initialization retries.

Each Harbor attempt retains a private `0600`
`<freeze-manifest>.mcp-readiness.json` receipt before temporary Harbor logs are
removed. The receipt contains at most eight structured checks: readiness code,
elapsed time, tool availability, execution return code, endpoint digest, pinned
image digest and network mode. It never retains commands, stdout/stderr,
credentials or working directories. The existing 30-second readiness deadline,
two-second connection attempts and 250-millisecond retry delay are unchanged.
Missing tools, TCP deadline, shell/exec failures and malformed status responses
have distinct `MCP_BRIDGE_READINESS_*` infrastructure codes in the native failure
artifact. Cancellation and execution timeouts remain cancellation/timeout
exceptions, and secondary diagnostic-write failures do not replace the primary
readiness failure. These pre-coding diagnostics do not grant a retry or change a
missing outcome into a scored failure.

Completed task failures are retained with a null reward and a stable failure
classification. Their frozen source trajectories remain in the cohort;
discarding them would introduce survivorship bias. Runtime, lifecycle,
credential, attestation, and malformed-output failures still stop the run.

Run preflight first. It verifies the clean repository, locked corpus and
toolchain, exact host/container Codex identities, model availability, task
image build provenance, registry digest, separate verifier environment builds
and capacity. A paid run then requires explicit confirmation:

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config <resolved-config.json> --confirm-paid-run
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config <resolved-config.json> --confirm-paid-run
```

Run the two-source product-path proof by adding the same flag to preflight and
run:

```bash
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  preflight --config <resolved-quick-config.json> --confirm-paid-run \
  --product-path-proof
pnpm --filter @koed-labs/evals eval:experience-replay -- \
  run --config <resolved-quick-config.json> --confirm-paid-run \
  --product-path-proof
```

For the subscription-backed proof, replace `--confirm-paid-run` with
`--codex-subscription`. Subscription mode does not submit paid API requests.
It records API-equivalent cost for comparison but does not enforce that
counterfactual amount as provider spend. Timeouts, concurrency, per-call token
limits, call limits, disk admission and artifact-size bounds still apply.

For API-key runs, the configured paid stop prevents new admissions. In-flight replay work may
consume at most `maximum_top_level_attempt_cost_usd` per concurrent attempt.
Full-corpus template preparation receives that finite allowance once per
selected corpus task because it prepares all selected tasks in one job.
Trajectory judgments run sequentially, so the reported
`maximum_concurrent_overshoot_usd` adds one
`maximum_judge_call_cost_usd` to the concurrent replay-attempt bound; judge
cost is deliberately not folded into replay-attempt cost. The independent
provider spending limit must be between the paid stop and that worst-case
bound. Memory preparation, replay and trajectory-judge costs are reported
separately. Do not run a paid profile without explicit operator confirmation
and a verified provider limit.

## Resume And Evidence

The resolved config, manifest and balanced schedule are immutable before paid
work begins. The append-only journal records admission, agent start and an
attested terminal artifact per execution generation.

- Completed attempts are never rerun.
- A pre-agent interruption may use a new generation under the same attempt ID.
- An interruption after agent start is retained as a missing outcome and is not
  silently repeated.
- A source missing after agent start blocks dependent Memory preparation.
- Recorded runs require a clean tracked Koed source tree, persist its exact Git
  commit, and reject resume under a different source revision.
- Recorded resume rejects changed runtime, Codex or task-image attestations.
- A process-identity lease prevents concurrent run/resume writers and only
  reclaims a lease after proving its Linux owner stale.

Reports include every attempted replay and distinguish admission, setup, agent,
teardown and missing-outcome failures. Telemetry is collected from Harbor,
Codex, Koed Recall, Memory Answer, LCM, embeddings and runtime observers. A
metric that cannot be observed is explicitly unavailable; it is never replaced
with invented zeroes.

## Blind Trajectory Judge

Terminal-Bench reward is the sole task-performance result. After all replay
attempts finish, a separate judge compares each required pair using only the
public task instruction, the sanitized source experience, sanitized replay
trajectories frozen before verification, and each attempt's public reward/pass
state. Conditions are deterministically hidden behind opaque `A` and `B`
labels. The judge never receives verifier logs, hidden tests, reference
solutions, condition names, database identities or local paths.

The secondary judgment measures progress quality, efficiency, error
recognition, failed-approach avoidance and informed failure. Retrieval quality,
correct prior-experience reuse and distraction resistance are nullable when the
attempt did not visibly retrieve experience. Every non-zero assessment must
cite an exact supplied event reference, and unknown or cross-candidate
references are rejected. Equal Terminal-Bench scores can therefore expose
useful behavior without being reclassified as a task win.

Judge failures remain missing secondary observations and never retry or alter a
replay. Judge latency, token usage and cost are reported as evaluation overhead
and excluded from treatment comparisons. Quick and standard runs use the
configured GPT-5.6 Luna medium-reasoning judge; smoke uses a deterministic tie.

## Resource Comparisons

Every required comparison reports paired task-first deltas for observed agent
wall time, complete sequential trial time, setup/agent/verifier timings,
uncached and cached input, output and
reasoning tokens, provider/API-equivalent/subscription costs, turns, tool and
MCP calls and failures, Memory Answer work, recall searches/expansions/stages,
and evidence count. The top-level token classes include the coding agent and
Memory Answer worker exactly once; the worker breakdown remains separate for
diagnosis. Missing telemetry stays `null`, and parallel durations are never
summed into invented elapsed time.

Preparation telemetry is resumable without rewriting history. Every
preparation invocation publishes an immutable, sequence-addressed attempt
artifact. A run publishes `preparation-telemetry.json` only after every
required template is ready; that completion summary references the ordered
attempt history, final template count and total preparation cost. An
interrupted attempt therefore remains diagnosable without being mistaken for
the final preparation state after a successful resume.

## Cleanup

Each replay owns its database clone, private Redis Unix socket, API, Local AI
Runtime, MCP credential, AI Client home and child processes. Teardown revokes
credentials first, terminates processes, removes transient resources and emits
cleanup attestations. Incomplete runs retain frozen templates so a safe resume
can re-adopt them; completed runs remove them.

Run the benchmark checks with:

```bash
pnpm --filter @koed-labs/evals test
pnpm --filter @koed-labs/evals eval:experience-replay:harbor:test
```

After a completed smoke run, PostgreSQL must contain no database whose name
starts with `koed_eval_`. Publication sanitization never edits raw artifacts in
place and fails if credential-shaped content remains.

## Common Benchmark CLI

The common [benchmark CLI](benchmarks.md) adds configuration, bounded execution,
progress and normalized exports around this runner. Existing commands and pinned
TB3 protocols remain available. Explicit TB4 full-profile configuration uses
separate verified task/reward manifests; it never relabels a saved TB3 corpus.

Full-profile experiments with new coding or helper models must explicitly select
`model_policy: "configured-v1"`. Omitting it preserves the historical protocol's
fixed model restrictions and configuration identities. The selected policy is
bound into new run plans. Configure source qualification and later evaluation
independently; qualified Codex sources can be reused by a Codex or Claude coding
AI Client, but Claude source generation remains unsupported. TB4 campaign
provenance uses its actual release commit, not the historical TB3 commit.

The TB3 proof-fixture `oracle-repeated-study` selector is not a TB4 protocol.
Use an explicitly pinned TB4 qualification/campaign or causal configuration;
support for a TB4 single-artifact repeated study is not implied.

## Standalone Cold Baseline

Run an independent no-Memory baseline without creating or qualifying sources:

```bash
pnpm --filter @koed-labs/evals eval:experience-replay preflight \
  --config <native-config.json> --cold-baseline --baseline-repeats 1
pnpm --filter @koed-labs/evals eval:experience-replay run \
  --config <native-config.json> --cold-baseline --baseline-repeats 1 \
  --confirm-paid-run
```

The same native coordinator and Harbor engine execute only cold attempts.
`--baseline-task-digests <sha256:...,sha256:...>` narrows the pinned dataset;
otherwise the profile's hardware-eligible tasks are selected. CPU-only remains
the default. The resolved task cohort, repeats and coding-token budget are bound
to the run plan and resume identity. Baseline options do not combine with oracle
or source-generation options.

Only the selected Codex or Claude coding AI Client and task/verifier container
runtime are needed. Cold mode does not initialize Koed's product adapter,
PostgreSQL, embeddings, Memory Answer workers, LCM or judges, and does not
require unused provider credentials. Existing full-profile role declarations
remain provenance metadata but do not reserve helper sessions or incur helper
budget. Task packages and actual images still require normal attestation.

The report describes standalone no-Memory results, not a paired Memory effect.
Successful source-generation attempts are selection-conditioned and must not
be substituted for this baseline. Match dataset, selected tasks, model, effort
and runtime settings when designing a later Memory/control comparison.
