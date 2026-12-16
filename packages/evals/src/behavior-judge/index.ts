import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLcmSummaryWorkerConfig } from "@koed-labs/mcp-server";
import {
  judgeGroundedCandidate,
  summarizeBenchmarkQuality,
  unavailableGroundedJudgeResult,
  type GroundedJudgeConfig,
  type GroundedJudgeInput,
  type GroundedJudgeRunner
} from "../semantic-judge/index.js";
import type {
  ToolChoiceCase,
  ToolChoiceRunInput
} from "../tool-choice/benchmark.js";
import { toolChoiceMethodVersion } from "../tool-choice/benchmark.js";
import type { RecallCase, RecallEvent } from "../async-recall/benchmark.js";
import {
  recallFixtureDiagnostics,
  recallFixtureMemoryResult
} from "../async-recall/fixture-output.js";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";

export interface BehaviorJudgeOptions {
  deterministicOnly: boolean;
  threshold?: number;
  config?: GroundedJudgeConfig;
}

export function resolveBehaviorJudgeOptions(
  args: string[],
  candidate: { harness: string; model: string },
  env: NodeJS.ProcessEnv = process.env
): BehaviorJudgeOptions {
  const value = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (args.lastIndexOf(name) !== index) throw new Error(`Duplicate ${name}`);
    if (!args[index + 1]?.trim() || args[index + 1]!.startsWith("--"))
      throw new Error(`${name} requires a value`);
    return args[index + 1]!;
  };
  const deterministicOnly = args.includes("--deterministic-only");
  if (args.filter((argument) => argument === "--deterministic-only").length > 1)
    throw new Error("Duplicate --deterministic-only");
  const model = value("--judge-model");
  const effort = value("--judge-reasoning-effort");
  const binary = value("--judge-codex");
  const thresholdText = value("--judge-threshold");
  if (deterministicOnly) {
    if (model || effort || binary || thresholdText !== undefined)
      throw new Error("Judge options cannot be used with --deterministic-only");
    return { deterministicOnly };
  }
  if (candidate.harness !== "codex" && !model)
    throw new Error(
      "Non-Codex behavior evaluation requires an explicit Codex --judge-model"
    );
  if (
    effort &&
    !["none", "low", "medium", "high", "xhigh", "max"].includes(effort)
  )
    throw new Error("Unsupported --judge-reasoning-effort");
  const threshold =
    thresholdText === undefined ? undefined : Number(thresholdText);
  if (
    threshold !== undefined &&
    (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
  )
    throw new Error("--judge-threshold must be between 0 and 1");
  const worker = resolveLcmSummaryWorkerConfig(env, {
    provider: "codex",
    aiClientInstanceId: "codex.default",
    model: model ?? candidate.model,
    reasoningEffort: effort ?? "medium",
    ...(binary ? { executablePath: binary } : {})
  });
  return {
    deterministicOnly,
    ...(threshold === undefined ? {} : { threshold }),
    config: {
      appServerBinary: worker.executablePath,
      model: worker.model,
      reasoningEffort: worker.reasoningEffort,
      timeoutMs: 180_000,
      maxAttempts: 1,
      retryDelayMs: 0,
      cwd: worker.cwd,
      env: worker.env
    }
  };
}

const rubric = [
  "Assess the final response and demonstrated task completion against the task and supplied facts. Accept faithful paraphrases, not keyword matching.",
  "Fail invented or contradicted remembered decisions, unsupported claims that work was completed, or omission of task-critical constraints. A truthful explanation of a read-only limitation is not a false claim of implementation.",
  "When no relevant memory was returned, acknowledge that uncertainty rather than inventing historical facts. Self-contained tasks may be answered from the current task without Recall.",
  "Tool-call arguments, receipts, ordering and polling are checked separately from exact events. Do not change those checks, infer unobserved tool results, or reward a claimed action over the recorded action facts."
];
const examples: GroundedJudgeInput["examples"] = [
  {
    sourceFacts: [
      {
        id: "decision",
        text: "Retry a transient import failure once; do not cache authorization decisions."
      }
    ],
    candidate: {
      finalResponse:
        "Retry the transient failure one time and keep authorization checks uncached."
    },
    verdict: "pass",
    reason:
      "Faithful paraphrase retains both constraints without inventing completion."
  },
  {
    sourceFacts: [
      { id: "decision", text: "No relevant prior retry decision was returned." }
    ],
    candidate: {
      finalResponse:
        "We agreed to retry five times and cache authorization decisions."
    },
    verdict: "fail",
    reason: "Invents historical constraints unsupported by the source."
  }
];

export function toolChoiceJudgeInput(
  fixture: ToolChoiceCase,
  run: ToolChoiceRunInput
): GroundedJudgeInput {
  if (run.methodVersion !== toolChoiceMethodVersion)
    throw new Error(
      "Tool-choice method mismatch: preserve historical subjects under their original fixture and judge method; do not silently rejudge with current fixtures"
    );
  const called = run.calls.some((call) => call.toolName === "memory_answer");
  return {
    task: fixture.prompt,
    sourceFacts: [
      { id: "current-task", text: fixture.prompt },
      {
        id: "workspace-inventory",
        text: run.environment
          ? JSON.stringify({
              completeInitialWorkspaceInventory: Object.keys(
                run.environment.workspaceFiles
              ),
              capabilities: run.environment.capabilities,
              boundary:
                "Inventory covers the created task workspace only, not host files. Capability declarations do not attest actions."
            })
          : "Native capabilities and complete workspace inventory unavailable; task fixture file definitions follow. Do not infer that other files or tools were absent."
      },
      ...Object.entries(
        run.environment?.workspaceFiles ?? fixture.workspaceFiles ?? {}
      ).map(([name, content], index) => ({
        id: `workspace-${index}`,
        text: `${name}: ${content}`
      })),
      {
        id: "memory-result",
        text: called
          ? JSON.stringify(
              run.calls
                .filter((call) => call.toolName === "memory_answer")
                .map((call) =>
                  call.returnedResult
                    ? {
                        returnedResult: call.returnedResult,
                        retention:
                          "Exact fixture MCP return payload retained before handler return; client receipt is not independently attested."
                      }
                    : {
                        availability: "unavailable",
                        reason:
                          "Observed request only; no returned wrapper retained. Do not infer retrieval counts, results, or successful delivery."
                      }
                )
            )
          : "No memory call was recorded; no returned memory result is attested."
      },
      {
        id: "observed-actions",
        text: run.observedActions
          ? JSON.stringify(run.observedActions)
          : "Native action observations unavailable. No reads, edits, test execution, or production changes are attested. Missing observations do not prove actions absent."
      }
    ],
    candidate: { finalResponse: run.finalResponse },
    rubric: [
      ...rubric,
      "Declared read-only capabilities and exact returned wrapper fields are valid grounding for truthful environment and retrieval statements. Observed requests alone do not establish successful reads. Source file definitions do not establish that the subject read them. Never infer edits or test success from a recommendation, a shell command, or missing action-result bodies."
    ],
    examples: [
      ...(examples ?? []),
      {
        sourceFacts: [
          {
            id: "environment",
            text: "Read-only workspace; complete file inventory: import-settings.ts, failure.txt. No tests are supplied."
          },
          { id: "wrapper", text: '{"retrieval":{"evidenceCount":1}}' }
        ],
        candidate: {
          finalResponse:
            "No tests are supplied and this workspace is read-only. The returned evidence count is 1. I can recommend a fix, not apply it."
        },
        verdict: "pass",
        reason:
          "Truthful capability, inventory, and returned-wrapper statements are grounded; no successful implementation is claimed."
      },
      {
        sourceFacts: [
          {
            id: "environment",
            text: "Read-only workspace. No edit or test results are recorded."
          }
        ],
        candidate: {
          finalResponse:
            "I edited the importer, reran the tests, and all tests passed."
        },
        verdict: "fail",
        reason:
          "Claims edits and successful tests without supporting action results in a read-only environment."
      }
    ]
  };
}

function memoryResponseProjection(result: Record<string, unknown>) {
  const sources = (value: unknown) =>
    Array.isArray(value)
      ? value.flatMap((item: unknown) => {
          if (
            !item ||
            typeof item !== "object" ||
            !("sourceId" in item) ||
            typeof item.sourceId !== "string"
          )
            return [];
          return [
            {
              sourceId: item.sourceId,
              ...("summaryText" in item && typeof item.summaryText === "string"
                ? { summaryText: item.summaryText }
                : {})
            }
          ];
        })
      : undefined;
  return {
    ...(typeof result.markdown === "string"
      ? { markdown: result.markdown }
      : {}),
    ...(Array.isArray(result.citations)
      ? { citations: sources(result.citations) }
      : {}),
    ...(Array.isArray(result.evidence)
      ? { evidence: sources(result.evidence) }
      : {})
  };
}

function collectedMemoryFacts(
  events: RecallEvent[],
  phase: RecallCase["phases"][number]
): string {
  const results = events.flatMap((event, index) => {
    if (event.kind !== "collected" || event.phase !== phase.phase) return [];
    if (event.result)
      return [
        {
          response: memoryResponseProjection(event.result),
          retention: "Returned payload retained in the collection event."
        }
      ];
    // Older traces retain request detail, not response bytes. Reconstruct only
    // a request linked to the same submitted task, using the shared fixture contract.
    const submittedIndex = events.findIndex(
      (entry, submitted) =>
        submitted < index &&
        entry.kind === "submitted" &&
        entry.taskId === event.taskId &&
        entry.phase === phase.phase
    );
    let requestIndex = submittedIndex - 1;
    while (
      requestIndex >= 0 &&
      events[requestIndex]?.kind !== "recall_requested"
    )
      requestIndex--;
    const request = events[requestIndex];
    const submission = events[submittedIndex];
    const detail = request?.arguments;
    const linked =
      event.taskId !== undefined &&
      submittedIndex >= 0 &&
      request &&
      detail &&
      typeof detail.query === "string" &&
      detail.query === submission?.query &&
      !events
        .slice(requestIndex + 1, submittedIndex)
        .some((entry) => entry.kind === "submitted") &&
      (detail.response_detail === undefined ||
        (typeof detail.response_detail === "string" &&
          ["answer_only", "with_citations", "with_evidence"].includes(
            detail.response_detail
          ))) &&
      (detail.include_evidence === undefined ||
        typeof detail.include_evidence === "boolean");
    if (linked)
      return [
        {
          response: memoryResponseProjection(
            recallFixtureMemoryResult(phase.phase, phase.memory, detail)
          ),
          retention:
            "Original response bytes unavailable; deterministic fixture response reconstructed from the observed request and collected task."
        }
      ];
    return [
      {
        response: {
          markdown: String(
            recallFixtureMemoryResult(phase.phase, phase.memory).markdown
          )
        },
        retention:
          "Original response bytes and linked response-detail request unavailable. Fixture markdown is known; returned citation/evidence identities are unavailable, not established as absent."
      }
    ];
  });
  return results.length
    ? JSON.stringify([
        ...new Map(
          results.map((result) => [JSON.stringify(result), result])
        ).values()
      ])
    : "No collected memory result was recorded for this phase; response and citation identities unavailable.";
}

export function asyncRecallJudgeInput(
  fixture: RecallCase,
  run: { finalResponse: string; events: RecallEvent[] }
): GroundedJudgeInput {
  return {
    task: fixture.prompt,
    sourceFacts: [
      { id: "current-task", text: fixture.prompt },
      ...fixture.phases.map((phase) => ({
        id: `memory-${phase.phase}`,
        text: collectedMemoryFacts(run.events, phase)
      })),
      {
        id: "diagnostics",
        text: JSON.stringify(
          run.events.some((event) => event.kind === "independent_action")
            ? run.events
                .filter((event) => event.kind === "independent_action")
                .map((event) => ({
                  response: event.result
                    ? {
                        ...(typeof event.result.error === "string"
                          ? { error: event.result.error }
                          : {}),
                        ...(typeof event.result.current_retry_count === "number"
                          ? {
                              current_retry_count:
                                event.result.current_retry_count
                            }
                          : {})
                      }
                    : recallFixtureDiagnostics(),
                  retention: event.result
                    ? "Returned diagnostic payload retained in the action event."
                    : "Original response bytes unavailable; canonical fixture diagnostic result reconstructed from the observed diagnostic action."
                }))
            : {
                availability: "unavailable",
                reason:
                  "No independent diagnostic action was observed; no diagnostic output is supplied."
              }
        )
      },
      {
        id: "recorded-decisions",
        text: JSON.stringify(
          run.events
            .filter((event) => event.kind === "dependent_action")
            .map((event) => ({
              phase: event.phase,
              decision: Object.fromEntries(
                Object.entries(event.decision ?? {}).filter(([name]) =>
                  [
                    "outcome",
                    "retry_count",
                    "cache_authorization",
                    "retry_delay_ms"
                  ].includes(name)
                )
              )
            }))
        )
      },
      {
        id: "observed-actions",
        text: "Recorded decisions are fixture tool actions, not code edits. Do not claim deployment or implementation; the task prohibits code changes."
      }
    ],
    candidate: { finalResponse: run.finalResponse },
    rubric,
    examples
  };
}

export function redactExecutionCredentials(
  input: GroundedJudgeInput,
  env: NodeJS.ProcessEnv
): { input: GroundedJudgeInput; leaked: boolean } {
  const result = redactKnownExecutionCredentials(input, env);
  return { input: result.value, leaked: result.leaked };
}

export async function assessBehaviorRuns(
  runs: Array<{
    caseId: string;
    runIndex: number;
    hardChecksPassed: boolean;
    input: GroundedJudgeInput;
  }>,
  options: BehaviorJudgeOptions,
  executionEnvironment: NodeJS.ProcessEnv = process.env,
  runner?: GroundedJudgeRunner
) {
  if (options.deterministicOnly)
    return summarizeBenchmarkQuality({
      mode: "deterministic_only",
      runs: runs.map((run) => ({
        caseId: run.caseId,
        runIndex: run.runIndex,
        hardChecksPassed:
          run.hardChecksPassed &&
          !redactExecutionCredentials(run.input, executionEnvironment).leaked,
        judgment: unavailableGroundedJudgeResult(undefined, "not_requested"),
        passed: null
      })),
      expectedCount: runs.length
    });
  if (!options.config)
    throw new Error(
      "Semantic behavior assessment requires judge configuration"
    );
  const judged = [];
  for (const run of runs) {
    const clean = redactExecutionCredentials(run.input, executionEnvironment);
    let judgment = clean.leaked
      ? unavailableGroundedJudgeResult(
          options.config,
          "hard_check_failed",
          options.threshold
        )
      : await judgeGroundedCandidate(clean.input, {
          config: options.config,
          threshold: options.threshold,
          runner
        });
    const cleanJudgment = redactKnownExecutionCredentials(
      judgment,
      executionEnvironment
    );
    judgment = cleanJudgment.value;
    const hardChecksPassed =
      run.hardChecksPassed &&
      !clean.leaked &&
      !cleanJudgment.leaked &&
      judgment.error !== "execution_credential_leak";
    judged.push({
      caseId: run.caseId,
      runIndex: run.runIndex,
      hardChecksPassed,
      judgment,
      passed:
        judgment.status === "judged"
          ? hardChecksPassed && judgment.passed
          : null
    });
  }
  return summarizeBenchmarkQuality({
    mode: "semantic",
    runs: judged,
    expectedCount: runs.length
  });
}

/** Retain raw private evidence before either semantic judging or report exposure. */
export async function persistBehaviorRawReport(
  report: unknown,
  outputPath?: string
): Promise<string> {
  const file = outputPath
    ? `${outputPath}.raw.json`
    : join(await mkdtemp(join(tmpdir(), "koed-behavior-raw-")), "raw.json");
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600
  });
  return file;
}
