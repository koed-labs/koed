# Behavior Benchmark Quality

Live `tool-choice` and `async-recall` runs use the shared source-grounded LLM
judge by default. The versioned `quality` section is the primary semantic result.
Legacy points, event traces, argument checks, receipt ordering and polling
diagnostics remain separate and deterministic. A semantic pass cannot override
a failed hard check. A missing or failed judge is unavailable, not a pass.

The judge assesses faithful use of recalled facts, final-response truthfulness
and demonstrated task completion. Its small rubric accepts paraphrases and
includes one faithful and one fabricated-memory example. It does not judge
the evaluated model's identity, prior points, or the operator's instructions.
Subject prompts and tool descriptions are unchanged.

Async grounding includes diagnostic results only for observed diagnostic actions,
and memory citation/evidence identities only for collected task responses. New
fixture events retain the returned payload. Older traces can reconstruct the
deterministic response using the shared fixture contract when the observed
request is linked to the collected task; this is explicitly labeled as a
reconstruction, not retained response bytes. Missing actions or unlinked response
detail remain unavailable, rather than being inferred from the final response.

## Subject Guidance

Both behavior runners accept `--guidance tools-only|koed-standard`. The default
`tools-only` adds no workspace guidance; the same production MCP instructions,
tool descriptions, case prompts, fixture responses and judge rubric remain.
`koed-standard` installs the exact canonical
`prompts/codex-global-agent-guidance.md` bytes into the subject workspace as
Codex `AGENTS.md` or Claude `CLAUDE.md`. Reports identify the condition, native
workspace channel, SHA256 and available repository commit. They do not establish
that a model followed or even loaded the requested guidance. The canonical block
is not the older Harbor Stop-hook guidance.

Legacy `--agents-guidance <file>` remains available for explicitly labeled
`provided_custom` experiments. It cannot accompany `--guidance` and is never
reported as the standard condition. No host-global instruction files are copied.
The workspace writer does not isolate global or ancestor instructions: measured
Docker runs require controlled homes and ancestors separately. Native builtin
tools differ: Claude exposes `Read`; Codex uses its native read-only sandbox.
MCP fixture tools do not vary by guidance condition.

Guidance is not installed into the independent judge workspace. Production
retrieval and LCM workers retain their own production prompts. Async Codex runs
capture JSON event/usage metadata separately from `--output-last-message`; only
the actual final response is passed as the candidate answer to the judge.

## Independent Judge Role

`--judge-model`, `--judge-reasoning-effort`, `--judge-codex` and
`--judge-threshold` configure the independent Codex judge. A Codex candidate may
inherit its candidate model; any other candidate harness must provide an explicit
Codex `--judge-model` before execution. Judge effort defaults to `medium` and the
threshold defaults to the shared policy's `0.85`. Binary and subscription
environment discovery uses the product's Codex worker configuration, never the
Claude candidate binary. One judge attempt is allowed per completed run; errors
are not silently rerolled.

`--deterministic-only` explicitly skips semantic assessment. Its quality status
is `skipped`, with no semantic pass rate. Judge options cannot accompany that
mode. Exact hard failures still fail the command.

## Evidence And Privacy

Raw evidence is retained before any judge call in a create-only `0600`
`<out>.raw.json` checkpoint. Without `--out`, the checkpoint is retained under
a private temporary directory. Reports and raw checkpoints are private evidence;
do not publish them as sanitized artifacts.

Judge input projects only purpose-built fixture facts, observed decision values
and the final response. SDK metadata, environment values, model/profile labels
and old grades are not supplied. Literal credential values from known execution
environment variables are replaced with `[REDACTED_EXECUTION_CREDENTIAL]` and
cause a privacy hard failure; unrelated fixture canaries are not guessed from
their appearance. A detected input leak prevents a judge call. Judge output is
also checked before inclusion in the quality result. Raw originals remain only
in the private evidence checkpoint.

These are synthetic behavior fixtures, not production retrieval or delivery
measurements. Existing pilot artifacts are not regraded or modified by enabling
this policy, and new semantic calls require a newly approved live run.
