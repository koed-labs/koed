# LCM Summary Generation Benchmark

The live runner uses the product LCM Summary worker for generation. Its provider
is selected by `MEMORY_LCM_SUMMARY_PROVIDER`; `--model` and
`--reasoning-effort` configure that generator.

Executable selection is role-specific:

- `--codex` overrides the Codex generator, preserving existing Codex runs.
- `--claude` overrides the Claude generator and requires the Claude provider.
- `--judge-codex` independently overrides the Codex semantic judge.

Without an override, each role uses product discovery for its own AI Client.
The judge uses the product-discovered `codex.default` instance and its environment,
independently of the generator executable and instance environment.

Semantic judging is the default. `--semantic-judge` remains accepted for existing
commands. Non-Codex generation requires an explicit `--judge-model`; Codex
generation may inherit the generator model. Judge effort defaults to `medium`
and can be selected with `--judge-reasoning-effort`. There is one judge attempt
per candidate, without automatic retries. `--deterministic-only` retains exact
diagnostics but reports semantic quality as skipped, never as a semantic pass.
Its CLI exit checks only hard constraints; `passed` is null, not semantic success.
Judge options conflict with that mode. Contradictory provider flags fail before
native execution.

The new `lcm-summary-semantic-judge-v3` assessment uses the shared
`source-grounded-judge-v1` rubric and output contract. Its model-blind prompt
contains ordered source facts, the candidate summary, a short rubric and simple
faithful/unsupported examples. It does not contain generator identity or old
point scores. Faithful paraphrases do not need to match expected wording.
Schema validity, exact sensitive-literal exclusion and resolution of lexical
anchors against actual source bytes remain hard checks. Other semantic quality
is judged from sources, not gated by phrase lists.

The top-level `quality` record is primary for new runs. It binds the threshold,
rubric/base-instruction policy and actual prompt hashes, requested judge controls,
native returned model and available usage. Missing or failed judgments are
unavailable; aggregate mean and pass rate are null unless every expected
judgment exists. The older deterministic point fields remain diagnostics.
Historical reports and scores are not rewritten; comparisons need a fresh plan
for this assessment version. Native model labels and requested effort do not
independently prove effective model routing or reasoning intensity.
New live reports expose semantic-primary `passed` and preserve the old boolean
as `deterministicPassed`; the original offline diagnostic scorer is unchanged.

## Adding A Benchmark

Reuse `semantic-judge/index.ts` rather than adding another native judge runner:

```ts
const judgment = await judgeGroundedCandidate(
  {
    task: "Preserve the accepted deployment decision.",
    sourceFacts: [{ id: "decision", text: "Local storage was accepted." }],
    candidate: "Data stays on this machine.",
    rubric: ["Faithful paraphrases pass; unsupported decisions fail."]
  },
  { config: independentlyResolvedCodexJudge }
);
const quality = summarizeBenchmarkQuality({
  mode: "semantic",
  runs: [
    {
      caseId: "deployment",
      runIndex: 0,
      hardChecksPassed: true,
      judgment,
      passed: null
    }
  ]
});
```

Adapters provide task/source facts and retain only genuine exact hard checks.
Known execution credentials are blocked before a judge call and redacted from
returned metadata. Persisted quality is checked with `parseBenchmarkQuality`.
External benchmark verifiers remain authoritative; supplementary LLM assessment
must never replace their native reward or silently rewrite an official score.

The common scheduler reserves one generator session and one Codex judge session
for mixed Claude/Pi generation plus judging. This conservative total of two
counts against the global and per-harness limits even though the roles execute
sequentially; it does not claim two simultaneous agents.

Recorded model/effort settings are requested controls. Offline native-boundary
tests verify their rendering into CLI arguments or SDK/app-server messages;
neither configuration nor rendering proves that a model obeyed instructions or
used a particular reasoning intensity.
