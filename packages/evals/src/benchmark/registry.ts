import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { toolChoiceCases } from "../tool-choice/cases.js";
import { toolChoiceMethodVersion } from "../tool-choice/benchmark.js";
import { asyncRecallCases } from "../async-recall/cases.js";
import { retrievalSuccessCases } from "../retrieval-success/cases.js";
import { curatedMemoryIntakeCases } from "../curated-memory-intake/cases.js";
import { questions as curatedComparisonQuestions } from "../curated-comparison/fixture.js";
import { heldOutIntakeCases } from "../curated-comparison/intake-fixtures.js";
import { lcmSummaryBenchmarkCases } from "../lcm-summary-generation/cases.js";
import { workerJsonCases } from "../worker-json/cases.js";
import { retrievalArenaCases } from "../retrieval-arena/cases.js";
import { createRetrievalArenaArms } from "../retrieval-arena/arms.js";
import {
  deliveryScenarios,
  claudeDeliveryScenarios
} from "../../src/memory-delivery/benchmark.mjs";
import {
  resolveExperienceReplayConfig,
  type TaskHardwarePolicy
} from "../experience-replay/core/config.js";
import { attestPinnedInputs } from "../experience-replay/preflight.js";
import { inspectTerminalBenchSetup } from "./terminal-bench.js";
import { parseExperienceReplayCommand } from "../experience-replay/command.js";
import { inspectOracleCorpusCollection } from "../experience-replay/oracle-corpus-collection.js";
import {
  inspectOracleCorpusArtifact,
  ORACLE_CORPUS_ARTIFACT_FILE
} from "../experience-replay/oracle-corpus-artifact.js";
import { inspectOracleCampaignDefinition } from "../experience-replay/oracle-campaign-manifest.js";
import { inspectOracleQualificationManifest } from "../experience-replay/oracle-qualification-manifest.js";
import {
  assertNoSymlinkComponents,
  isPathInside
} from "../experience-replay/artifacts.js";
import type {
  BenchmarkJob,
  BenchmarkSelection,
  ModelProfile,
  SuiteCapability
} from "./types.js";

export const nativeReportPath =
  "__BENCHMARK_JOB_DIRECTORY__/native-report.json";
export const suiteCases: Record<string, string[]> = {
  "tool-choice": toolChoiceCases.map((entry) => entry.id),
  "async-recall": asyncRecallCases.map((entry) => entry.id),
  "retrieval-success": retrievalSuccessCases.map((entry) => entry.id),
  "curated-memory-intake": curatedMemoryIntakeCases.map((entry) => entry.id),
  "curated-comparison": curatedComparisonQuestions.map((entry) => entry.id),
  "curated-intake-wording": heldOutIntakeCases.map((entry) => entry.id),
  "lcm-summary-generation": lcmSummaryBenchmarkCases.map((entry) => entry.id),
  "worker-json": workerJsonCases.map((entry) => entry.id),
  "retrieval-arena": retrievalArenaCases.map((entry) => entry.id),
  "memory-delivery": [
    ...new Set([
      ...deliveryScenarios,
      ...claudeDeliveryScenarios,
      "mixed",
      "concurrent"
    ])
  ]
};

const capability = (
  id: string,
  description: string,
  modes: string[],
  harnesses: ModelProfile["harness"][] = [],
  limitations: string[] = []
): SuiteCapability => ({
  id,
  description,
  modes,
  harnesses,
  limitations,
  ...(suiteCases[id] ? { case_ids: suiteCases[id] } : {}),
  evidence:
    id === "general-memory"
      ? "packages/evals/src/index.ts"
      : id === "longmemeval" || id === "memoryagentbench"
        ? `packages/evals/src/reference-memory/${id}.ts`
        : `packages/evals/src/${id}`
});

export const suiteCapabilities: SuiteCapability[] = [
  ...["longmemeval", "memoryagentbench"].map((suite) =>
    capability(
      suite,
      suite === "longmemeval"
        ? "LongMemEval-S untuned reference pilot"
        : "MemoryAgentBench FactConsolidation reference pilot",
      suite === "longmemeval" ? ["qa", "retrieval"] : ["pilot"],
      ["codex"],
      [
        `Direct command: benchmark ${suite} --config <private.json>${suite === "longmemeval" ? " [--mode qa|retrieval]" : ""}; native Docker execution and durable resume; not yet admitted by the common multi-suite scheduler`,
        ...(suite === "longmemeval"
          ? [
              "Retrieval-only uses a declared production source-stage diagnostic or imported session rankings; any/all recall is separate from QA accuracy."
            ]
          : [])
      ]
    )
  ),
  capability(
    "curated-comparison",
    "Reviewed Curated Memory alone versus MemPalace",
    ["pilot"],
    ["codex"],
    [
      "Direct command: benchmark curated-comparison --config <private.json> --confirm-paid-run; controlled Docker model roles and native MemPalace mining; common scheduler integration is not yet supported"
    ]
  ),
  {
    ...capability(
      "curated-rapid",
      "Small, paired Curated-only Recall and write-treatment diagnostics",
      ["qa"],
      ["codex"],
      [
        "Direct command: benchmark curated-rapid --config <private.json> [--plan | --resume <directory>]; source-only proposals and real API writes; no transcript/LCM fallback"
      ]
    ),
    evidence: "packages/evals/src/curated-comparison/rapid-fixtures.ts"
  },
  {
    ...capability(
      "curated-intake-wording",
      "Paired Curated Memory intake wording and review coverage",
      ["wording-ab"],
      ["codex"],
      [
        "Direct command: benchmark curated-intake-wording --config <private.json> --confirm-paid-run; controlled Docker model roles, native tool-call relay to MCP; no common scheduler"
      ]
    ),
    evidence: "packages/evals/src/curated-comparison/intake-wording.ts"
  },
  capability(
    "beam",
    "BEAM memory pilot",
    ["pilot"],
    ["codex"],
    [
      "Direct command only: benchmark beam --config <private.json>; unified plan/run and Docker scheduling are not supported yet"
    ]
  ),
  capability(
    "general-memory",
    "Deterministic memory engine invariants",
    ["deterministic"],
    [],
    ["Whole-suite runner; individual case selection unsupported"]
  ),
  capability(
    "tool-choice",
    "Memory tool selection",
    ["score", "live"],
    ["codex", "claude"],
    [
      "Claude uses the Operator's local subscription through Koed's native credential environment; personal instruction-source limits are disclosed"
    ]
  ),
  capability(
    "async-recall",
    "Asynchronous recall behavior",
    ["deterministic", "score", "live"],
    ["codex", "claude"],
    [
      "Claude uses the Operator's local subscription through Koed's native credential environment; personal instruction-source limits are disclosed"
    ]
  ),
  capability(
    "memory-delivery",
    "Native AI Client memory delivery",
    ["live"],
    ["codex", "claude", "pi"],
    [
      "Pi requires options.provider; Pi reasoning overrides are unsupported; Claude reasoning overrides are unsupported"
    ]
  ),
  capability(
    "curated-memory-intake",
    "Curated Memory intake workflows",
    [
      "self-test",
      "score",
      "deterministic-workflow",
      "reviewer-adversarial",
      "live-ai-client"
    ],
    ["codex"],
    [
      "Workflow modes require PostgreSQL; live AI Client effort overrides are unsupported"
    ]
  ),
  capability(
    "lcm-summary-generation",
    "LCM Summary generation and scoring",
    ["live"],
    ["codex", "claude", "pi"]
  ),
  capability(
    "retrieval-success",
    "Memory Answer retrieval success",
    ["deterministic", "score", "live"],
    ["codex", "claude", "pi"]
  ),
  capability(
    "memory-recall",
    "Composite tool-choice and retrieval success",
    ["live"],
    [],
    [
      "Native composite configuration only; generic profiles and case filters unsupported"
    ]
  ),
  capability(
    "retrieval-arena",
    "Comparative retrieval arms",
    ["deterministic", "live"],
    ["codex"],
    ["External native configuration; product state is exclusive"]
  ),
  capability(
    "retrieval-scale",
    "Retrieval scale report",
    ["report"],
    [],
    ["Load generation, import and cleanup remain explicit native commands"]
  ),
  capability(
    "experience-replay",
    "Pinned Terminal-Bench experience replay",
    ["run"],
    [],
    [
      "External native configuration preserves model pins, task count and nested concurrency"
    ]
  ),
  capability("worker-json", "Worker structured output scoring", ["score"], []),
  capability(
    "terminal-bench-4",
    "Terminal-Bench 4 setup inventory",
    ["setup"],
    [],
    [
      "Unpaid setup inspection only; model execution uses a pinned experience-replay runtime config"
    ]
  ),
  {
    ...capability(
      "embedding-service",
      "Native embedding runtime matrix",
      [],
      [],
      [
        "Use benchmarks/embedding-service/run_embedding_matrix.sh explicitly; model downloads and Docker lifecycle are not admitted by the unified scheduler"
      ]
    ),
    evidence: "benchmarks/embedding-service"
  },
  {
    ...capability(
      "memory-delivery-readiness",
      "Packaged native delivery readiness",
      [],
      [],
      [
        "Use native packaged-readiness.mjs explicitly; integration readiness is not a scored benchmark"
      ]
    ),
    evidence: "packages/evals/src/memory-delivery/packaged-readiness.mjs"
  }
];

const aliases: Record<string, string> = {
  "memory-quality": "general-memory",
  workers: "worker-json",
  "lcm-summary": "lcm-summary-generation",
  "memory-delivery:claude": "memory-delivery"
};
const fail = (message: string): never => {
  throw new Error(message);
};
const arenaArmIds = new Set(createRetrievalArenaArms().map((arm) => arm.id));
async function inspectGenerationDestination(
  destination: string,
  root: string,
  reuseCollection: boolean
): Promise<string[]> {
  const repository = await realpath(root);
  if (isPathInside(destination, repository))
    fail("Oracle generation destination must be outside the repository");
  let existing = destination;
  let metadata;
  for (;;) {
    try {
      metadata = await lstat(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      existing = dirname(existing);
    }
  }
  await assertNoSymlinkComponents(existing);
  if (existing !== destination) return [];
  if (!reuseCollection)
    fail(
      "Oracle source generation destination already exists; use a replay protocol to reuse a corpus"
    );
  if (!metadata.isDirectory() || (metadata.mode & 0o777) !== 0o700)
    fail("Oracle qualification destination must be a 0700 directory");
  if (!(await readdir(destination)).length) return [];
  const collection = await inspectOracleCorpusCollection({
    corpusRoot: destination,
    repositoryRoot: root
  });
  return [...collection.directories.values()].map((directory) =>
    join(directory, ORACLE_CORPUS_ARTIFACT_FILE)
  );
}
const arenaEnvironment = [
  "KOED_EVAL_EMBEDDING_DIMENSIONS",
  "KOED_EVAL_EMBEDDING_MODEL",
  "KOED_EVAL_EMBEDDING_SERVICE_URL",
  "KOED_EVAL_PRODUCT_API_URL",
  "KOED_EVAL_PRODUCT_DATABASE_URL",
  "KOED_EVAL_PRODUCT_STATE_MANIFEST",
  "KOED_EVAL_NO_LEXICAL_INDEX_MANIFEST",
  "KOED_EVAL_NO_LEXICAL_PRODUCT_API_URL",
  "KOED_EVAL_INPUT_PRICE_PER_MILLION_USD",
  "KOED_EVAL_OUTPUT_PRICE_PER_MILLION_USD",
  ...["READER", "JUDGE", "REWRITE", "PRODUCT"].flatMap((role) =>
    [
      "MODEL",
      "REASONING_EFFORT",
      "ARTIFACT",
      "ARTIFACT_REVISION",
      "ARTIFACT_HASH",
      "TOKENIZER",
      "TOKENIZER_REVISION",
      "ACCELERATION",
      "INPUT_PRICE_PER_MILLION_USD",
      "OUTPUT_PRICE_PER_MILLION_USD"
    ].map((field) => `KOED_EVAL_${role}_${field}`)
  )
];

export async function planSelection(
  selection: BenchmarkSelection,
  context: {
    root: string;
    configDirectory: string;
    profiles: Record<string, ModelProfile>;
    taskHardware?: TaskHardwarePolicy;
    executionKind?: "host-diagnostic" | "docker";
  }
): Promise<{ jobs: BenchmarkJob[]; warnings: string[]; inputs?: string[] }> {
  const suite = aliases[selection.suite] ?? selection.suite;
  if (suite === "curated-comparison")
    fail(
      "Curated Memory comparison uses the direct benchmark curated-comparison command"
    );
  if (suite === "curated-intake-wording")
    fail(
      "Curated intake wording uses the direct benchmark curated-intake-wording command"
    );
  if (suite === "beam")
    fail(
      "BEAM pilot uses benchmark beam --config <private.json>; unified plan/run scheduling is not supported yet"
    );
  if (
    suite === "longmemeval" ||
    suite === "memoryagentbench" ||
    suite === "curated-rapid"
  )
    fail(
      `Reference pilot uses benchmark ${suite} --config <private.json>; common multi-suite scheduling is not supported yet`
    );
  if (
    selection.auth_roles &&
    (suite !== "experience-replay" || context.executionKind !== "docker")
  )
    fail("Explicit auth roles require controlled Harbor execution");
  const entry =
    suiteCapabilities.find((candidate) => candidate.id === suite) ??
    fail(`Unknown benchmark suite: ${suite}`);
  const mode = selection.mode ?? entry.modes[0]!;
  if (!entry.modes.length)
    fail(`${suite} is native-only: ${entry.limitations.join("; ")}`);
  if (!entry.modes.includes(mode))
    fail(`Unsupported mode ${mode} for ${suite}`);
  const repeats = selection.repeats ?? 1;
  if (!Number.isSafeInteger(repeats) || repeats < 1)
    fail("repeats must be a positive integer");
  for (const [name, items] of [
    ["profiles", selection.profiles],
    ["cases", selection.cases]
  ] as const) {
    if (items && new Set(items).size !== items.length)
      fail(`Duplicate ${name} are unsupported`);
  }
  const options = selection.options ?? {};
  if (options.guidance !== undefined) {
    if (
      !["tool-choice", "async-recall"].includes(suite) ||
      !["tools-only", "koed-standard"].includes(String(options.guidance))
    )
      fail("guidance must be tools-only or koed-standard for a behavior suite");
    if (options["agents-guidance"] !== undefined)
      fail("guidance conflicts with agents-guidance");
  }
  const used = new Set<string>();
  const value = (
    key: string
  ): string | number | boolean | string[] | undefined => {
    used.add(key);
    return options[key];
  };
  const text = (key: string): string | undefined => {
    const item = value(key);
    if (item === undefined) return undefined;
    if (typeof item !== "string" || !item.trim())
      fail(`${key} must be a nonempty string`);
    return item as string;
  };
  const flagOptions = (keys: string[]): string[] =>
    keys.flatMap((key) => {
      const item = value(key);
      if (item === undefined) return [];
      if (["semantic-judge", "deterministic-only"].includes(key)) {
        if (typeof item !== "boolean") fail(`${key} must be boolean`);
        return item ? [`--${key}`] : [];
      }
      const numeric = [
        "threshold",
        "judge-threshold",
        "delay-ms",
        "tool-choice-runs",
        "retrieval-runs"
      ].includes(key);
      if (numeric) {
        if (typeof item !== "number" || !Number.isFinite(item) || item < 0)
          fail(`${key} must be a nonnegative number`);
        if (
          ["threshold", "judge-threshold"].includes(key) &&
          (item as number) > 1
        )
          fail(`${key} must be at most 1`);
        if (
          !["threshold", "judge-threshold"].includes(key) &&
          (!Number.isSafeInteger(item) || (item as number) < 1)
        )
          fail(`${key} must be a positive integer`);
      } else if (typeof item !== "string" || !item.trim())
        fail(`${key} must be a nonempty string`);
      return [
        `--${key}`,
        key === "agents-guidance"
          ? resolve(context.configDirectory, String(item))
          : String(item)
      ];
    });
  const pathOption = (key: string) => {
    const item = text(key);
    return item ? resolve(context.configDirectory, item) : undefined;
  };
  const configPath = selection.config
    ? resolve(context.configDirectory, selection.config)
    : undefined;
  const arenaConfig =
    suite === "retrieval-arena" && configPath
      ? (JSON.parse(await readFile(configPath, "utf8")) as {
          layers?: string[];
          arms?: string[];
          splits?: string[];
          env?: Record<string, string>;
        })
      : undefined;
  if (
    configPath &&
    !["experience-replay", "retrieval-arena", "terminal-bench-4"].includes(
      suite
    )
  )
    fail(`${suite} does not accept external config`);
  const profileNames: Array<string | undefined> = selection.profiles?.length
    ? selection.profiles
    : [undefined];
  const paidMode =
    mode === "live" ||
    mode === "deterministic-workflow" ||
    mode === "reviewer-adversarial" ||
    mode === "live-ai-client";
  let subjectMaxAttempts: number | undefined;
  if (options["subject-max-attempts"] !== undefined) {
    const requested = value("subject-max-attempts");
    if (
      mode !== "live" ||
      !["retrieval-success", "lcm-summary-generation"].includes(suite) ||
      typeof requested !== "number" ||
      !Number.isSafeInteger(requested) ||
      requested < 1 ||
      requested > 25
    )
      fail(
        "subject-max-attempts requires a live retrieval/LCM suite and an integer from 1 to 25"
      );
    subjectMaxAttempts = requested as number;
  }
  const supportsSemanticJudging =
    mode === "live" &&
    [
      "tool-choice",
      "async-recall",
      "retrieval-success",
      "lcm-summary-generation"
    ].includes(suite);
  let semanticJudging = false;
  if (supportsSemanticJudging) {
    const deterministicOnly = value("deterministic-only");
    const semantic = value("semantic-judge");
    if (
      [deterministicOnly, semantic].some(
        (item) => item !== undefined && typeof item !== "boolean"
      )
    )
      fail("Judging mode options must be boolean");
    if (deterministicOnly === true && semantic === true)
      fail("deterministic-only conflicts with semantic-judge=true");
    semanticJudging = deterministicOnly !== true && semantic !== false;
    if (
      !semanticJudging &&
      [
        "judge-model",
        "judge-reasoning-effort",
        "judge-threshold",
        "judge-codex"
      ].some((key) => options[key] !== undefined)
    )
      fail("Judge options require semantic judging; remove deterministic-only");
  }
  if (!paidMode && suite !== "retrieval-arena" && selection.profiles?.length)
    fail(`${suite}/${mode} does not accept model profiles`);
  let cases: Array<string | undefined> = [undefined];
  const splitCases =
    (paidMode &&
      [
        "tool-choice",
        "async-recall",
        "retrieval-success",
        "curated-memory-intake",
        "lcm-summary-generation",
        "memory-delivery"
      ].includes(suite)) ||
    suite === "async-recall" ||
    suite === "retrieval-arena" ||
    (suite === "curated-memory-intake" && mode === "deterministic-workflow");
  if (splitCases)
    cases = selection.cases?.length
      ? selection.cases
      : suite === "retrieval-arena"
        ? retrievalArenaCases
            .filter(
              (entry) =>
                !arenaConfig?.splits?.length ||
                arenaConfig.splits.includes(entry.split)
            )
            .map((entry) => entry.id)
        : suite === "memory-delivery"
          ? [undefined]
          : suiteCases[suite]!;
  else if (selection.cases?.length)
    fail(`${suite}/${mode} does not expose case selection`);
  if (
    selection.cases?.some(
      (id) => suiteCases[suite] && !suiteCases[suite]!.includes(id)
    )
  )
    fail(`Unknown case for ${suite}`);
  if (
    suite === "async-recall" &&
    mode === "score" &&
    selection.cases?.length !== 1
  )
    fail("async-recall/score requires exactly one case for the input trace");
  const jobs: BenchmarkJob[] = [];
  const inputs = new Set<string>();
  if (options.guidance === "koed-standard")
    inputs.add(resolve(context.root, "prompts/codex-global-agent-guidance.md"));
  const planningWarnings = new Set<string>();
  let replayPlan:
    | {
        args: string[];
        files: Record<string, string> | undefined;
        paid: boolean;
        sessions: number;
        reservations: BenchmarkJob["sessions_by_harness"];
        taskCohort: BenchmarkJob["task_cohort"];
        terminationGraceMs: number | undefined;
        exclusive: string[];
      }
    | undefined;
  for (const profileName of profileNames) {
    const profile = profileName
      ? (context.profiles[profileName] ??
        fail(`Unknown model profile: ${profileName}`))
      : undefined;
    if (
      profile?.harness === "pi" &&
      ["retrieval-success", "lcm-summary-generation"].includes(suite) &&
      !profile.model.includes("/")
    )
      fail("Pi worker profiles require a full provider/model ID");
    if (suite === "lcm-summary-generation") {
      if (options.codex !== undefined && profile?.harness !== "codex")
        fail(
          "LCM options.codex selects the Codex generator; use judge-codex for the judge"
        );
      if (options.claude !== undefined && profile?.harness !== "claude")
        fail("LCM options.claude requires a Claude generator profile");
    }
    if (profile && !entry.harnesses.includes(profile.harness))
      fail(`${suite} does not support harness ${profile.harness}`);
    if (
      ["tool-choice", "async-recall"].includes(suite) &&
      profile?.harness === "claude" &&
      profile.reasoning === "none"
    )
      fail(
        "Native Claude fixture runners require an advertised --effort value; omit reasoning instead of none"
      );
    if (
      paidMode &&
      !profile &&
      !["memory-recall", "retrieval-arena"].includes(suite)
    )
      fail(`${suite}/${mode} requires an explicit model profile`);
    if (
      profile &&
      profile.harness !== "codex" &&
      supportsSemanticJudging &&
      semanticJudging &&
      !options["judge-model"]
    )
      fail(
        "Non-Codex profiles require an explicit Codex judge-model for semantic judging"
      );
    const selectedCases =
      suite === "memory-delivery" && !selection.cases?.length
        ? profile!.harness === "claude"
          ? [...claudeDeliveryScenarios]
          : profile!.harness === "pi"
            ? [...deliveryScenarios, "mixed", "concurrent"]
            : [...deliveryScenarios]
        : cases;
    for (const caseId of selectedCases)
      for (let repeat = 1; repeat <= repeats; repeat++) {
        let script = `${suite}/index.js`;
        let args: string[] = [];
        let env: Record<string, string> | undefined;
        let files: Record<string, string> | undefined;
        let reservations: BenchmarkJob["sessions_by_harness"];
        let taskCohort: BenchmarkJob["task_cohort"];
        let terminationGraceMs: number | undefined;
        let paid = paidMode;
        let sessions = paid ? 1 : 0;
        const exclusive: string[] = [];
        if (suite === "general-memory") {
          script = "index.js";
        } else if (suite === "terminal-bench-4") {
          if (!configPath) fail("terminal-bench-4/setup requires config");
          inspectTerminalBenchSetup(
            JSON.parse(await readFile(configPath!, "utf8"))
          );
          script = "benchmark/cli.js";
          args = [
            "terminal-bench",
            "setup",
            "--config",
            configPath!,
            "--output",
            nativeReportPath,
            context.taskHardware === "all" ? "--include-gpu" : "--cpu-only"
          ];
        } else if (suite === "experience-replay") {
          if (replayPlan) {
            const prepared = structuredClone(replayPlan);
            ({
              args,
              files,
              paid,
              sessions,
              reservations,
              taskCohort,
              terminationGraceMs
            } = prepared);
            exclusive.push(...prepared.exclusive);
          } else {
            if (!configPath) fail("experience-replay requires config");
            const rawNative = JSON.parse(
              await readFile(configPath!, "utf8")
            ) as Record<string, unknown>;
            const taskHardware = context.taskHardware ?? "cpu-only";
            if (
              rawNative.task_hardware === "all" &&
              taskHardware === "cpu-only"
            )
              planningWarnings.add(
                "The outer CPU-only task policy overrides task_hardware=all in the native replay config; explicitly select --include-gpu or task_hardware=all in the benchmark config to include GPU tasks."
              );
            rawNative.task_hardware = taskHardware;
            const protocol = text("protocol") ?? "causal";
            const coldBaseline = protocol === "cold-baseline";
            const native = resolveExperienceReplayConfig(rawNative, {
              coldBaseline
            });
            terminationGraceMs = (native.timeouts.teardown_seconds + 5) * 1000;
            if (terminationGraceMs > 300_000)
              fail(
                "Replay teardown budget exceeds the common executor's 300-second cleanup bound"
              );
            const protocols: Record<string, string | undefined> = {
              causal: undefined,
              "cold-baseline": "--cold-baseline",
              "product-path-proof": "--product-path-proof",
              "oracle-seeded-proof": "--oracle-seeded-proof",
              "oracle-repeated-study": "--oracle-repeated-study",
              "oracle-qualify": "--oracle-qualify",
              "oracle-campaign": "--oracle-campaign"
            };
            if (!Object.hasOwn(protocols, protocol))
              fail(`Unsupported replay protocol: ${protocol}`);
            if (
              native.coding_agent.harness === "claude" &&
              ![
                "cold-baseline",
                "oracle-repeated-study",
                "oracle-campaign"
              ].includes(protocol)
            )
              fail(
                "Claude evaluation requires an existing qualified Codex source corpus via oracle-repeated-study or oracle-campaign; source generation is unsupported"
              );
            const isolated = {
              ...rawNative,
              output_dir: "__BENCHMARK_JOB_DIRECTORY__/native-replay"
            };
            if (
              resolveExperienceReplayConfig(isolated, { coldBaseline })
                .semantic_config_hash !== native.semantic_config_hash
            )
              fail(
                "Isolating replay output unexpectedly changed native semantic configuration"
              );
            files = {
              "native-config.json": `${JSON.stringify(isolated, null, 2)}\n`
            };
            args = [
              "run",
              "--config",
              "__BENCHMARK_JOB_DIRECTORY__/native-config.json"
            ];
            paid = native.profile !== "smoke";
            if (paid) args.push("--confirm-paid-run");
            if (protocols[protocol]) args.push(protocols[protocol]!);
            const baselineRepeats = value("baseline-repeats");
            const baselineDigestsOption = value("baseline-task-digests");
            if (
              !coldBaseline &&
              (baselineRepeats !== undefined ||
                baselineDigestsOption !== undefined)
            )
              fail(
                "baseline-repeats and baseline-task-digests require protocol cold-baseline"
              );
            let baselineTaskDigests: string[] | undefined;
            if (coldBaseline) {
              const count = baselineRepeats ?? 1;
              if (
                typeof count !== "number" ||
                !Number.isSafeInteger(count) ||
                count < 1 ||
                count > 100
              )
                fail("baseline-repeats must be an integer from 1 to 100");
              args.push("--baseline-repeats", String(count));
              if (baselineDigestsOption !== undefined) {
                if (
                  !Array.isArray(baselineDigestsOption) ||
                  !baselineDigestsOption.length ||
                  baselineDigestsOption.some(
                    (digest) => !/^sha256:[a-f0-9]{64}$/u.test(digest)
                  ) ||
                  new Set(baselineDigestsOption).size !==
                    baselineDigestsOption.length
                )
                  fail(
                    "baseline-task-digests must be a unique nonempty SHA-256 task digest array"
                  );
                baselineTaskDigests = baselineDigestsOption as string[];
                args.push(
                  "--baseline-task-digests",
                  baselineTaskDigests.join(",")
                );
              }
            }
            const sourcePaths = new Map<string, string>();
            for (const key of [
              "oracle-corpus",
              "oracle-brief",
              "oracle-campaign-manifest",
              "oracle-qualification-manifest"
            ]) {
              const supplied = pathOption(key);
              if (supplied) {
                sourcePaths.set(key, supplied);
                args.push(`--${key}`, supplied);
              }
            }
            const oracleRepeats = value("oracle-repeats");
            if (oracleRepeats !== undefined) {
              if (
                typeof oracleRepeats !== "number" ||
                !Number.isSafeInteger(oracleRepeats) ||
                oracleRepeats < 1 ||
                oracleRepeats > 100
              )
                fail("oracle-repeats must be an integer from 1 to 100");
              args.push("--oracle-repeats", String(oracleRepeats));
            }
            const subscription = value("codex-subscription");
            if (subscription !== undefined && typeof subscription !== "boolean")
              fail("codex-subscription must be boolean");
            if (subscription === true) args.push("--codex-subscription");
            parseExperienceReplayCommand(args);
            const corpus = sourcePaths.get("oracle-corpus");
            let campaignTaskDigests: readonly string[] | undefined;
            let campaignTaskUniverseDigests: readonly string[] | undefined;
            if (protocol === "oracle-repeated-study") {
              const entry = await inspectOracleCorpusArtifact({
                corpusDirectory: corpus!,
                repositoryRoot: context.root
              });
              if (
                native.coding_agent.harness === "claude" &&
                entry.source.sanitization.trajectory.agent.name !== "codex"
              )
                fail(
                  "Claude evaluation currently requires an existing qualified Codex source corpus"
                );
              inputs.add(join(corpus!, ORACLE_CORPUS_ARTIFACT_FILE));
            } else if (protocol === "oracle-campaign") {
              const collection = await inspectOracleCorpusCollection({
                corpusRoot: corpus!,
                repositoryRoot: context.root
              });
              if (
                native.coding_agent.harness === "claude" &&
                [...collection.entries.values()].some(
                  (entry) =>
                    entry.source.sanitization.trajectory.agent.name !== "codex"
                )
              )
                fail(
                  "Claude evaluation currently requires existing qualified Codex source corpora"
                );
              const campaign = await inspectOracleCampaignDefinition({
                manifestPath: sourcePaths.get("oracle-campaign-manifest")!,
                repositoryRoot: context.root
              });
              campaignTaskDigests = campaign.shardTaskDigests;
              campaignTaskUniverseDigests = campaign.taskUniverseDigests;
              if (
                collection.entries.size !==
                  campaign.taskUniverseDigests.length ||
                campaign.taskUniverseDigests.some(
                  (digest) => !collection.entries.has(digest)
                )
              )
                fail(
                  "Oracle campaign corpus must exactly cover the declared task universe"
                );
              for (const directory of collection.directories.values())
                inputs.add(join(directory, ORACLE_CORPUS_ARTIFACT_FILE));
            } else if (
              protocol === "oracle-seeded-proof" ||
              protocol === "oracle-qualify"
            ) {
              for (const artifact of await inspectGenerationDestination(
                corpus!,
                context.root,
                protocol === "oracle-qualify"
              ))
                inputs.add(artifact);
              if (protocol === "oracle-qualify") {
                const qualification = await inspectOracleQualificationManifest({
                  manifestPath: sourcePaths.get(
                    "oracle-qualification-manifest"
                  )!,
                  repositoryRoot: context.root
                });
                campaignTaskDigests = qualification.tasks.map(
                  (task) => task.taskDigest
                );
              }
            }
            for (const [key, source] of sourcePaths)
              if (key !== "oracle-corpus") {
                await readFile(source);
                inputs.add(source);
              }
            if (paid) {
              const executionKinds: Record<
                string,
                NonNullable<Parameters<typeof attestPinnedInputs>[1]>
              > = {
                causal: "benchmark_profile",
                "cold-baseline": "cold_baseline",
                "product-path-proof": "product_path_proof",
                "oracle-seeded-proof": "oracle_seeded_product_proof",
                "oracle-repeated-study": "oracle_seeded_repeated_study",
                "oracle-qualify": "oracle_corpus_qualification",
                "oracle-campaign": "oracle_seeded_campaign"
              };
              const attestation = await attestPinnedInputs(
                native.profile,
                executionKinds[protocol]!,
                campaignTaskDigests,
                campaignTaskUniverseDigests,
                native.dataset,
                taskHardware,
                ...(baselineTaskDigests
                  ? ([baselineTaskDigests] as const)
                  : ([] as const))
              );
              taskCohort = attestation.taskCohort;
              if (taskCohort)
                planningWarnings.add(
                  `Native replay ${taskCohort.policy} task cohort selects ${taskCohort.selectedTaskCount} of ${taskCohort.universeTaskCount} tasks; ${taskCohort.exclusions.length} GPU-required tasks excluded by policy.`
                );
            }
            if (native.dataset)
              inputs.add(resolve(context.root, native.dataset.corpus_manifest));
            const controlled = context.executionKind === "docker";
            if (
              selection.auth_roles?.coding_max_concurrent_readers !==
                undefined &&
              native.coding_agent.harness !== "claude"
            )
              fail("Shared coding readers require Claude");
            if (paid && controlled && native.concurrency !== 1)
              fail(
                "Controlled TB4 currently requires coding concurrency1 and independent coding/helper grants"
              );
            // Controlled helpers share one full-process lease, including cleanup.
            const controlledHelpers =
              !coldBaseline && protocol !== "oracle-qualify" ? 1 : 0;
            sessions = paid
              ? controlled
                ? native.concurrency + controlledHelpers
                : coldBaseline
                  ? native.concurrency
                  : native.concurrency *
                      (2 +
                        native.admission.max_memory_answer_calls_per_attempt +
                        native.admission.max_preparation_calls_per_source) +
                    1
              : 0;
            if (sessions)
              reservations = coldBaseline
                ? { [native.coding_agent.harness ?? "codex"]: sessions }
                : native.coding_agent.harness === "claude"
                  ? {
                      claude: native.concurrency,
                      codex: sessions - native.concurrency
                    }
                  : { codex: sessions };
            if (!coldBaseline && !controlled)
              exclusive.push("experience-replay-product-runtime");
            replayPlan = structuredClone({
              args,
              files,
              paid,
              sessions,
              reservations,
              taskCohort,
              terminationGraceMs,
              exclusive
            });
          }
        } else if (suite === "retrieval-arena") {
          if (profile)
            fail(
              "retrieval-arena profiles are native multi-role config; generic profiles unsupported"
            );
          if (!configPath) fail("retrieval-arena requires external config");
          const native = arenaConfig!;
          for (const key of Object.keys(native))
            if (!["layers", "arms", "splits", "env"].includes(key))
              fail(`Unsupported arena config field: ${key}`);
          for (const [key, flag] of [
            ["layers", "layer"],
            ["arms", "arm"],
            ["splits", "split"]
          ] as const) {
            const items = native[key];
            if (
              items !== undefined &&
              (!Array.isArray(items) ||
                items.some((item) => typeof item !== "string"))
            )
              fail(`arena ${key} must be string[]`);
            if (key === "arms" && items?.some((item) => !arenaArmIds.has(item)))
              fail("Unknown arena arm");
            if (
              (key === "layers" || key === "splits") &&
              items?.some(
                (item) =>
                  !(
                    key === "layers"
                      ? ["retrieval_only", "fixed_reader", "product"]
                      : ["development", "validation", "held_out"]
                  ).includes(item)
              )
            )
              fail(`Unknown arena ${key}`);
            args.push(...(items ?? []).map((item) => `--${flag}=${item}`));
          }
          if (
            caseId &&
            native.splits?.length &&
            !native.splits.includes(
              retrievalArenaCases.find((entry) => entry.id === caseId)!.split
            )
          )
            fail(`Case ${caseId} is outside configured arena splits`);
          if (
            native.env &&
            (typeof native.env !== "object" ||
              Object.values(native.env).some(
                (item) => typeof item !== "string"
              ))
          )
            fail("arena env must contain strings");
          for (const key of Object.keys(native.env ?? {}))
            if (!arenaEnvironment.includes(key))
              fail(`Unsupported arena environment key: ${key}`);
          env = Object.fromEntries(
            arenaEnvironment.map((key) => [key, native.env?.[key] ?? ""])
          );
          if (
            mode === "deterministic" &&
            (Object.keys(native.env ?? {}).length ||
              native.layers?.some((layer) => layer !== "retrieval_only") ||
              native.arms?.some((arm) => arm !== "bm25"))
          )
            fail(
              "deterministic arena supports only retrieval_only/bm25 without environment overrides"
            );
          if (mode === "deterministic")
            args.push("--layer=retrieval_only", "--arm=bm25");
          else
            for (const role of ["READER", "JUDGE", "REWRITE", "PRODUCT"]) {
              if (
                !native.env?.[`KOED_EVAL_${role}_MODEL`] ||
                !native.env?.[`KOED_EVAL_${role}_REASONING_EFFORT`]
              )
                fail(
                  `live arena requires explicit ${role} model and reasoning effort in native env`
                );
            }
          paid = mode === "live";
          sessions = paid ? 4 : 0;
          if (paid) exclusive.push("retrieval-arena-product-runtime");
          args.push(
            "--runs=1",
            `--run-number=${repeat}`,
            `--output=${nativeReportPath}`
          );
        } else if (suite === "retrieval-scale") {
          script = "retrieval-arena/scale-cli.js";
          const input =
            pathOption("arena-report") ??
            fail("retrieval-scale/report requires options.arena-report");
          const attestation =
            pathOption("scope-attestation") ??
            fail("retrieval-scale/report requires options.scope-attestation");
          const scaleProfile =
            text("profile") ??
            fail("retrieval-scale/report requires options.profile");
          if (!["development-smoke", "realistic-launch"].includes(scaleProfile))
            fail("Unknown retrieval scale profile");
          args = [
            "report",
            `--arena-report=${input}`,
            `--scope-attestation=${attestation}`,
            `--profile=${scaleProfile}`,
            `--output=${nativeReportPath}`
          ];
        } else if (mode === "score") {
          const input =
            pathOption(suite === "async-recall" ? "trace" : "input") ??
            fail(`${suite}/score requires input`);
          args = [suite === "async-recall" ? "--trace" : "--score", input];
        } else if (mode === "self-test") args = ["--self-test-scorer"];
        else if (mode === "deterministic") {
          if (suite === "retrieval-success") args = ["--run-deterministic"];
        } else if (suite === "memory-delivery") {
          script = `../src/memory-delivery/native-${profile!.harness}-runner.mjs`;
          const validCases =
            profile!.harness === "claude"
              ? claudeDeliveryScenarios
              : profile!.harness === "pi"
                ? [...deliveryScenarios, "mixed", "concurrent"]
                : deliveryScenarios;
          if (caseId && !(validCases as readonly string[]).includes(caseId))
            fail(`Case ${caseId} unsupported for ${profile!.harness}`);
          if (profile!.harness === "pi" && !options.provider)
            fail("Pi delivery requires explicit options.provider");
          if (profile!.harness !== "codex" && profile!.reasoning !== undefined)
            fail(
              `${profile!.harness} delivery does not support reasoning overrides`
            );
          args.push(
            ...flagOptions(
              profile!.harness === "pi"
                ? ["provider", "sdk"]
                : [profile!.harness]
            )
          );
        } else {
          script = `${suite}/live-runner.js`;
          if (suite === "curated-memory-intake") {
            args.push("--mode", mode);
            if (profile?.reasoning !== undefined)
              fail(
                "curated-memory-intake generic reasoning override is unsupported"
              );
            args.push(
              ...flagOptions([
                "database-url",
                "judge-model",
                "judge-reasoning-effort",
                "codex"
              ])
            );
            sessions = paid ? 2 : 0;
          } else if (suite === "retrieval-success")
            args.push(
              ...flagOptions([
                "database-url",
                "embedding-provider",
                "embedding-service-url",
                "embedding-service-token",
                "query-instruction"
              ])
            );
          else if (suite === "async-recall")
            args.push(
              ...flagOptions([
                "delay-ms",
                "guidance",
                "agents-guidance",
                profile!.harness
              ])
            );
          else if (suite === "tool-choice")
            args.push(
              ...flagOptions(["guidance", "agents-guidance", profile!.harness])
            );
          else if (suite === "lcm-summary-generation") {
            args.push(...flagOptions(["threshold", "codex", "claude"]));
          } else if (suite === "memory-recall") {
            args.push(
              ...flagOptions([
                "database-url",
                "tool-choice-runs",
                "retrieval-runs"
              ])
            );
            exclusive.push("memory-recall-composite");
          }
          if (supportsSemanticJudging) {
            if (semanticJudging) {
              args.push(
                ...flagOptions([
                  "judge-model",
                  "judge-reasoning-effort",
                  "judge-threshold",
                  "judge-codex"
                ])
              );
              if (profile!.harness !== "codex") {
                sessions = 2;
                reservations = { [profile!.harness]: 1, codex: 1 };
              }
            } else args.push("--deterministic-only");
          }
          if (suite !== "memory-recall") args.push("--runs", "1");
        }
        if (profile) {
          if (["tool-choice", "async-recall"].includes(suite))
            args.push("--harness", profile.harness);
          const prefix =
            suite === "retrieval-success"
              ? "MEMORY_ANSWER"
              : suite === "lcm-summary-generation"
                ? "MEMORY_LCM_SUMMARY"
                : suite === "curated-memory-intake"
                  ? "MEMORY_CURATED_REVIEW"
                  : undefined;
          if (prefix)
            env = {
              ...env,
              [`${prefix}_PROVIDER`]: profile.harness,
              [`${prefix}_AI_CLIENT_INSTANCE`]: `${profile.harness}.default`,
              ...(subjectMaxAttempts !== undefined
                ? { [`${prefix}_MAX_ATTEMPTS`]: String(subjectMaxAttempts) }
                : {})
            };
          args.push(
            "--model",
            profile.model,
            ...(profile.reasoning
              ? ["--reasoning-effort", profile.reasoning]
              : [])
          );
        }
        if (caseId)
          args.push(
            ...(suite === "retrieval-arena"
              ? [`--case=${caseId}`]
              : ["--case", caseId])
          );
        if (
          ![
            "experience-replay",
            "terminal-bench-4",
            "retrieval-arena",
            "retrieval-scale"
          ].includes(suite)
        )
          args.push("--out", nativeReportPath);
        for (const key of Object.keys(options))
          if (!used.has(key))
            fail(`Unsupported option ${key} for ${suite}/${mode}`);
        const command = {
          executable: "node",
          args: [resolve(context.root, "packages/evals/dist", script), ...args],
          cwd: context.root,
          ...(env ? { env } : {})
        };
        const identity = {
          suite,
          ...(suite === "tool-choice"
            ? { method_version: toolChoiceMethodVersion }
            : {}),
          mode,
          caseId,
          repeat,
          profileName,
          profile,
          authRoles: selection.auth_roles,
          command,
          files
        };
        const hash = createHash("sha256")
          .update(JSON.stringify(identity))
          .digest("hex")
          .slice(0, 12);
        jobs.push({
          id: `${suite}-${hash}`,
          suite,
          ...(suite === "tool-choice"
            ? { method_version: toolChoiceMethodVersion }
            : {}),
          mode,
          repeat,
          ...(caseId ? { case_id: caseId } : {}),
          ...(profile ? { profile_name: profileName!, profile } : {}),
          ...(selection.auth_roles ? { auth_roles: selection.auth_roles } : {}),
          command,
          paid,
          model_sessions: sessions,
          ...(sessions
            ? {
                sessions_by_harness:
                  reservations ??
                  (profile
                    ? { [profile.harness]: sessions }
                    : suite === "memory-recall"
                      ? { codex: sessions, claude: sessions, pi: sessions }
                      : { codex: sessions })
              }
            : {}),
          ...(files ? { files } : {}),
          ...(taskCohort ? { task_cohort: taskCohort } : {}),
          ...(terminationGraceMs
            ? { termination_grace_ms: terminationGraceMs }
            : {}),
          exclusive_resources: exclusive,
          evidence: entry.evidence
        });
      }
  }
  return {
    jobs,
    ...(inputs.size ? { inputs: [...inputs].sort() } : {}),
    warnings: [
      ...planningWarnings,
      "Compiled runner commands require a completed workspace build; planning does not execute benchmarks.",
      ...(jobs.some(
        (job) =>
          ["tool-choice", "async-recall"].includes(job.suite) &&
          job.profile?.harness === "claude"
      )
        ? [
            "Claude uses the Operator's existing local subscription and native credential custody. Explicit settings/MCP/hooks/skills controls do not prove full personal-instruction isolation; native metadata records available source hashes."
          ]
        : []),
      ...(suite === "retrieval-arena" && mode === "live"
        ? [
            "Arena credentials must be provided by the external execution environment, never literal config or plan values."
          ]
        : [])
    ]
  };
}
