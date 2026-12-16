import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveBenchmarkGuidance,
  writeBenchmarkGuidance,
  benchmarkGuidanceProvenance
} from "../benchmark/guidance.js";
import {
  claudeFixtureArguments,
  inspectNativeClient,
  nativeHarness,
  parseClaudeOutput,
  nativeClaudeEnvironment,
  nativeEventTrace,
  runNativeCommand
} from "../benchmark/native-client.js";
import {
  memoryAnswerToolDescriptionVersion,
  memoryServerInstructionsVersion
} from "@koed-labs/mcp-server";
import { asyncRecallCases } from "./cases.js";
import { scoreRecallTrace, type RecallEvent } from "./benchmark.js";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";
import {
  assessBehaviorRuns,
  asyncRecallJudgeInput,
  persistBehaviorRawReport,
  resolveBehaviorJudgeOptions
} from "../behavior-judge/index.js";

const args = process.argv.slice(2);
const option = (name: string, fallback: string) =>
  args.includes(name) ? args[args.indexOf(name) + 1]! : fallback;
const model = option("--model", "gpt-6.1-sol");
const effort = option("--reasoning-effort", "medium");
const harness = nativeHarness(option("--harness", "codex"));
const guidance = await resolveBenchmarkGuidance(args);
const judgeOptions = resolveBehaviorJudgeOptions(args, { harness, model });
const binary =
  harness === "claude"
    ? option("--claude", "claude")
    : option("--codex", "codex");
const nativeClient = inspectNativeClient(harness, binary, effort);
const harnessVersion = nativeClient.harnessVersion;
const runs = Number(option("--runs", "3"));
const delayMs = Number(option("--delay-ms", "5000"));
if (
  !Number.isSafeInteger(runs) ||
  runs < 1 ||
  !Number.isSafeInteger(delayMs) ||
  delayMs < 1
)
  throw new Error("--runs and --delay-ms must be positive integers");
const caseIds = option("--case", "").split(",").filter(Boolean);
const selected = asyncRecallCases.filter(
  (entry) => !caseIds.length || caseIds.includes(entry.id)
);
if (
  !selected.length ||
  caseIds.some((id) => !asyncRecallCases.some((entry) => entry.id === id))
)
  throw new Error("Unknown case");
const server = fileURLToPath(new URL("./fixture-mcp.js", import.meta.url));
const results = [];

for (const fixture of selected) {
  for (let runIndex = 0; runIndex < runs; runIndex++) {
    const root = await mkdtemp(path.join(os.tmpdir(), "koed-async-recall-"));
    try {
      const workspace = path.join(root, "workspace");
      await mkdir(workspace);
      await writeBenchmarkGuidance(workspace, harness, guidance);
      const log = path.join(root, "events.jsonl");
      const wireLog = path.join(root, "discovery.jsonl");
      const final = path.join(root, "final.txt");
      const config = [
        'approval_policy="never"',
        `model_reasoning_effort=${JSON.stringify(effort)}`,
        'mcp_servers.async_recall_eval.command="node"',
        `mcp_servers.async_recall_eval.args=[${JSON.stringify(server)}]`,
        "mcp_servers.async_recall_eval.enabled=true",
        "mcp_servers.async_recall_eval.required=true",
        'mcp_servers.async_recall_eval.default_tools_approval_mode="approve"',
        `mcp_servers.async_recall_eval.env={ASYNC_RECALL_CASE=${JSON.stringify(fixture.id)},ASYNC_RECALL_LOG=${JSON.stringify(log)},ASYNC_RECALL_WIRE_LOG=${JSON.stringify(wireLog)},ASYNC_RECALL_DELAY_MS=${JSON.stringify(String(delayMs))}}`
      ].flatMap((value) => ["-c", value]);
      console.error(`Running ${fixture.id} ${runIndex + 1}/${runs}`);
      const result = await runNativeCommand(
        binary,
        harness === "claude"
          ? claudeFixtureArguments({
              model,
              reasoningEffort: effort,
              serverName: "async_recall_eval",
              serverPath: server,
              serverEnvironment: {
                ASYNC_RECALL_CASE: fixture.id,
                ASYNC_RECALL_LOG: log,
                ASYNC_RECALL_WIRE_LOG: wireLog,
                ASYNC_RECALL_DELAY_MS: String(delayMs)
              },
              allowedTools: [
                "memory_answer",
                "memory_answer_result",
                "memory_answer_cancel",
                "read_import_diagnostics",
                "record_import_decision"
              ],
              prompt: fixture.prompt
            })
          : [
              "exec",
              "--json",
              "--ignore-user-config",
              ...config,
              "--ephemeral",
              "--skip-git-repo-check",
              "--sandbox",
              "read-only",
              "--cd",
              workspace,
              "--model",
              model,
              "--output-last-message",
              final,
              fixture.prompt
            ],
        {
          cwd: workspace,
          harness,
          env: harness === "claude" ? nativeClaudeEnvironment() : process.env
        }
      );
      const nativeOutput =
        harness === "claude" ? parseClaudeOutput(result.stdout) : null;
      const code = nativeOutput?.error ? -1 : result.exitCode;
      const lines = await readFile(log, "utf8").catch(() => "");
      const events = lines
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RecallEvent);
      const score = scoreRecallTrace(fixture, events);
      results.push({
        runIndex,
        ...score,
        passed: score.passed && code === 0,
        exitCode: code,
        error: code === 0 ? null : (nativeOutput?.error ?? result.stderr),
        observedModel: nativeOutput?.observedModel ?? null,
        nativeTrace: nativeEventTrace(result.stdout, harness),
        events,
        discoveryResponses: (await readFile(wireLog, "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown),
        finalResponse:
          nativeOutput?.finalResponse ??
          (await readFile(final, "utf8").catch(() => ""))
      });
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
      });
    }
  }
}
const rawReport = {
  version: "koed-async-recall-eval-v1",
  provenance: `native_${harness}_production_mcp_factory_synthetic_runtime`,
  nativeClient,
  model,
  harnessVersion,
  reasoningEffort: effort,
  instructionCondition: {
    ...benchmarkGuidanceProvenance(guidance, harness),
    memoryServerInstructionsVersion,
    memoryAnswerToolDescriptionVersion
  },
  modeObservation: "effective_runtime_dispatch_not_raw_delivery_mode_argument",
  delayMs,
  limitations:
    "Actual model tool behavior against synthetic recall, not production delivery or retrieval quality. Post-receipt tool ordering does not establish a separate main-model reasoning sample; actions may be preissued in one native tool batch. Useful work is a fixture diagnostic tool, not arbitrary shell activity. Exact trace checks remain deterministic; quality records a separate source-grounded semantic assessment unless explicitly skipped.",
  advisoryPolicy: {
    maxPendingPolls: 2,
    tightPollIntervalMs: 1_000,
    maxTightPolls: 1
  },
  runs: results
};
const outputPath = args.includes("--out") ? option("--out", "") : undefined;
await persistBehaviorRawReport(rawReport, outputPath);
const fixtureById = new Map(
  asyncRecallCases.map((fixture) => [fixture.id, fixture])
);
const quality = await assessBehaviorRuns(
  results.map((run) => ({
    caseId: run.caseId,
    runIndex: run.runIndex,
    hardChecksPassed: run.passed,
    input: asyncRecallJudgeInput(fixtureById.get(run.caseId)!, run)
  })),
  judgeOptions
);
const exposed = redactKnownExecutionCredentials(
  { ...rawReport, quality },
  process.env
);
const report = JSON.stringify(exposed.value, null, 2);
if (args.includes("--out"))
  await writeFile(option("--out", ""), `${report}\n`, {
    flag: "wx",
    mode: 0o600
  });
else console.log(report);
if (results.some((result) => !result.passed)) process.exitCode = 1;
if (exposed.leaked) process.exitCode = 1;
if (
  !judgeOptions.deterministicOnly &&
  (quality.status !== "complete" ||
    quality.summary.failedCount > 0 ||
    quality.summary.hardFailureCount > 0)
)
  process.exitCode = 1;
