import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  memoryAnswerToolDescriptionVersion,
  memoryServerInstructionsVersion
} from "@koed-labs/mcp-server";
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
import { toolChoiceCases } from "./cases.js";
import { toolChoiceObservedActions } from "./native-observations.js";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";
import {
  assessBehaviorRuns,
  persistBehaviorRawReport,
  resolveBehaviorJudgeOptions,
  toolChoiceJudgeInput
} from "../behavior-judge/index.js";
import {
  scoreToolChoiceRun,
  toolChoiceMethodVersion,
  summarizeToolChoiceBenchmark,
  type ToolChoiceCall,
  type ToolChoiceRunInput
} from "./benchmark.js";

const args = process.argv.slice(2);

const optionValue = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const selectedCaseIds = new Set(
  optionValue("--case")
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean) ?? []
);

const runsOverride = optionValue("--runs")
  ? Number(optionValue("--runs"))
  : undefined;
if (
  runsOverride !== undefined &&
  (!Number.isSafeInteger(runsOverride) || runsOverride < 1)
)
  throw new Error("--runs must be a positive integer");
const model =
  optionValue("--model") ??
  process.env.MEMORY_TOOL_CHOICE_MODEL ??
  "gpt-6.1-sol";
const codexBinary =
  optionValue("--codex") ??
  process.env.MEMORY_CODEX_APP_SERVER_BINARY ??
  "codex";
const reasoningEffort = optionValue("--reasoning-effort");
const harness = nativeHarness(optionValue("--harness") ?? "codex");
const guidance = await resolveBenchmarkGuidance(args);
const instructionCondition = {
  benchmarkMethodVersion: toolChoiceMethodVersion,
  ...benchmarkGuidanceProvenance(guidance, harness),
  memoryAnswerToolDescriptionVersion,
  memoryServerInstructionsVersion
};
const judgeOptions = resolveBehaviorJudgeOptions(args, { harness, model });
const binary =
  harness === "claude" ? (optionValue("--claude") ?? "claude") : codexBinary;
const nativeClient = inspectNativeClient(harness, binary, reasoningEffort);
const outputPath = optionValue("--out");
const keepTemp = args.includes("--keep-temp");

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const fakeMcpServerPath = path.join(currentDirectory, "fake-memory-mcp.js");
const observedModels = new Set<string>();
const nativeTraces: {
  caseId: string;
  runIndex: number;
  trace: ReturnType<typeof nativeEventTrace>;
}[] = [];

const fixtureConfigArguments = (
  logPath: string,
  fakeMemoryAnswer: (typeof toolChoiceCases)[number]["fakeMemoryAnswer"]
): string[] => [
  // Isolate the fixture configuration while preserving normal credential custody.
  // No home override or credential copy is needed on the supported host.
  "--ignore-user-config",
  ...(reasoningEffort
    ? ["-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`]
    : []),
  "--enable",
  "mcp_2026_07_28",
  "-c",
  'approval_policy="never"',
  "-c",
  'mcp_servers.koed_tool_choice_eval.command="node"',
  "-c",
  `mcp_servers.koed_tool_choice_eval.args=[${JSON.stringify(fakeMcpServerPath)}]`,
  "-c",
  "mcp_servers.koed_tool_choice_eval.enabled=true",
  "-c",
  "mcp_servers.koed_tool_choice_eval.required=true",
  "-c",
  'mcp_servers.koed_tool_choice_eval.default_tools_approval_mode="approve"',
  "-c",
  `mcp_servers.koed_tool_choice_eval.env={CODEX_MCP_PROTOCOL_VERSION="2026-07-28",TOOL_CHOICE_LOG_PATH=${JSON.stringify(logPath)},TOOL_CHOICE_FAKE_MEMORY_ANSWER=${JSON.stringify(JSON.stringify(fakeMemoryAnswer))}}`
];

const parseToolCalls = async (logPath: string): Promise<ToolChoiceCall[]> => {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  const lines = (await readFile(logPath, "utf8"))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.map((line) => {
    const parsed = JSON.parse(line) as ToolChoiceCall;
    return {
      toolName: parsed.toolName,
      arguments: parsed.arguments,
      ...(parsed.returnedResult
        ? { returnedResult: parsed.returnedResult }
        : {})
    };
  });
};

const runOne = async (
  benchmarkCase: (typeof toolChoiceCases)[number],
  runIndex: number
): Promise<ToolChoiceRunInput> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-tool-choice-"));
  const workspace = path.join(root, "workspace");
  const logPath = path.join(root, "tool-calls.jsonl");
  const outputLastMessagePath = path.join(root, "last-message.txt");
  await mkdir(workspace, { recursive: true });
  for (const [filename, content] of Object.entries(
    benchmarkCase.workspaceFiles ?? {}
  )) {
    if (path.basename(filename) !== filename)
      throw new Error("Tool-choice fixture files must be workspace basenames");
    await writeFile(path.join(workspace, filename), content);
  }
  await writeBenchmarkGuidance(workspace, harness, guidance);
  const workspaceFiles: Record<string, string> = {};
  for (const filename of await readdir(workspace))
    workspaceFiles[filename] = await readFile(
      path.join(workspace, filename),
      "utf8"
    );

  try {
    const prompt = benchmarkCase.prompt;
    const result = await runNativeCommand(
      binary,
      harness === "claude"
        ? claudeFixtureArguments({
            model,
            reasoningEffort,
            serverName: "koed_tool_choice_eval",
            serverPath: fakeMcpServerPath,
            serverEnvironment: {
              CODEX_MCP_PROTOCOL_VERSION: "2026-07-28",
              TOOL_CHOICE_LOG_PATH: logPath,
              TOOL_CHOICE_FAKE_MEMORY_ANSWER: JSON.stringify(
                benchmarkCase.fakeMemoryAnswer ?? null
              )
            },
            allowedTools: ["memory_answer"],
            prompt
          })
        : [
            "exec",
            ...fixtureConfigArguments(logPath, benchmarkCase.fakeMemoryAnswer),
            "--json",
            "--ephemeral",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--cd",
            workspace,
            "--model",
            model,
            "--output-last-message",
            outputLastMessagePath,
            prompt
          ],
      {
        cwd: workspace,
        harness,
        env: harness === "claude" ? nativeClaudeEnvironment() : process.env,
        timeoutMs: 180_000
      }
    );
    const trace = nativeEventTrace(result.stdout, harness);
    nativeTraces.push({ caseId: benchmarkCase.id, runIndex, trace });
    if (trace.observedModel) observedModels.add(trace.observedModel);
    let claudeOutput: ReturnType<typeof parseClaudeOutput> | null = null;
    let nativeError =
      result.exitCode !== 0 ? `${harness} exited ${result.exitCode}` : null;
    if (!nativeError && harness === "claude") {
      try {
        claudeOutput = parseClaudeOutput(result.stdout);
        nativeError = claudeOutput.error;
      } catch {
        nativeError = "Native Claude emitted invalid event JSON";
      }
    }
    if (nativeError) {
      const failure = {
        model,
        nativeClient,
        instructionCondition,
        runInputs,
        nativeTraces,
        nativeFailure: {
          caseId: benchmarkCase.id,
          runIndex,
          exitCode: result.exitCode,
          error: nativeError,
          stderr: result.stderr,
          calls: await parseToolCalls(logPath)
        }
      };
      const rawFile = await persistBehaviorRawReport(failure, outputPath);
      if (outputPath)
        await writeFile(
          outputPath,
          `${JSON.stringify(redactKnownExecutionCredentials(failure, process.env).value, null, 2)}\n`,
          {
            mode: 0o600
          }
        );
      throw new Error(
        `Native behavior run failed; private raw evidence retained at ${rawFile}`
      );
    }
    if (claudeOutput?.observedModel)
      observedModels.add(claudeOutput.observedModel);
    return {
      caseId: benchmarkCase.id,
      runIndex,
      methodVersion: toolChoiceMethodVersion,
      environment: {
        workspaceFiles,
        capabilities:
          harness === "claude"
            ? [
                "Native tools: Read only",
                "Fixture MCP tool: memory_answer",
                "No shell, edit, write, or test-execution tool is enabled"
              ]
            : [
                "Native Codex sandbox: read-only",
                "Native read-only shell commands are available",
                "Fixture MCP tool: memory_answer",
                "No writable workspace or approval escalation is enabled"
              ]
      },
      observedActions: toolChoiceObservedActions(result.stdout, harness),
      calls: await parseToolCalls(logPath),
      finalResponse:
        claudeOutput?.finalResponse ??
        (fs.existsSync(outputLastMessagePath)
          ? await readFile(outputLastMessagePath, "utf8")
          : "")
    };
  } finally {
    if (keepTemp) {
      console.error(`Kept temp benchmark directory: ${root}`);
    } else {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
      });
    }
  }
};

const casesToRun =
  selectedCaseIds.size > 0
    ? toolChoiceCases.filter((benchmarkCase) =>
        selectedCaseIds.has(benchmarkCase.id)
      )
    : toolChoiceCases;

if (casesToRun.length === 0) {
  throw new Error("No benchmark cases selected");
}

const runInputs: ToolChoiceRunInput[] = [];
for (const benchmarkCase of casesToRun) {
  const runCount = runsOverride ?? benchmarkCase.runs;
  for (let runIndex = 0; runIndex < runCount; runIndex += 1) {
    console.error(`Running ${benchmarkCase.id} ${runIndex + 1}/${runCount}`);
    runInputs.push(await runOne(benchmarkCase, runIndex));
  }
}

const caseById = new Map(
  toolChoiceCases.map((benchmarkCase) => [benchmarkCase.id, benchmarkCase])
);
const scored = runInputs.map((run) =>
  scoreToolChoiceRun(caseById.get(run.caseId)!, run)
);
const summary = {
  benchmarkMethodVersion: toolChoiceMethodVersion,
  model,
  nativeClient,
  instructionCondition,
  observedModels: [...observedModels],
  nativeTraces,
  harnessVersion: nativeClient.harnessVersion,
  reasoningEffort: reasoningEffort ?? null,
  generatedAt: new Date().toISOString(),
  cases: casesToRun.map((benchmarkCase) => benchmarkCase.id),
  runInputs,
  ...summarizeToolChoiceBenchmark(scored)
};
await persistBehaviorRawReport(summary, outputPath);
const quality = await assessBehaviorRuns(
  runInputs.map((run, index) => ({
    caseId: run.caseId,
    runIndex: run.runIndex,
    hardChecksPassed: scored[index]!.details.every(
      (detail) => detail.score > 0
    ),
    input: toolChoiceJudgeInput(caseById.get(run.caseId)!, run)
  })),
  judgeOptions
);
const exposed = redactKnownExecutionCredentials(
  {
    ...summary,
    quality: { ...quality, methodVersion: toolChoiceMethodVersion }
  },
  process.env
);
const report = JSON.stringify(exposed.value, null, 2);
if (outputPath) {
  await writeFile(outputPath, `${report}\n`, { mode: 0o600 });
} else {
  console.log(report);
}
if (
  !judgeOptions.deterministicOnly &&
  (quality.status !== "complete" ||
    quality.summary.failedCount > 0 ||
    quality.summary.hardFailureCount > 0)
)
  process.exitCode = 1;
if (scored.some((run) => run.details.some((detail) => detail.score <= 0)))
  process.exitCode = 1;
if (exposed.leaked) process.exitCode = 1;
