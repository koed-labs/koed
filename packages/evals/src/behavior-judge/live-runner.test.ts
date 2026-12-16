import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { toolChoiceCases } from "../tool-choice/cases.js";
import { toolChoiceMethodVersion } from "../tool-choice/benchmark.js";
import { toolChoiceFixtureResult } from "../tool-choice/fixture-output.js";
import { asyncRecallCases } from "../async-recall/cases.js";
import { referenceTrace } from "../async-recall/index.js";
import { canonicalBenchmarkGuidancePath } from "../benchmark/guidance.js";

const roots: string[] = [];
const originalArguments = process.argv;
const originalExitCode = process.exitCode;
afterEach(async () => {
  process.argv = originalArguments;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

async function prepare(
  caseId: string,
  harness: "codex" | "claude" = "codex",
  guidance = "koed-standard"
) {
  vi.resetModules();
  const native = await import("../benchmark/native-client.js");
  const judge = await import("../semantic-judge/index.js");
  const root = await mkdtemp(join(tmpdir(), "koed-behavior-wiring-"));
  roots.push(root);
  const output = join(root, "report.json");
  process.argv = [
    process.execPath,
    "/fixture-runner.js",
    "--model",
    "fixture-candidate",
    "--case",
    caseId,
    "--runs",
    "1",
    "--guidance",
    guidance,
    "--harness",
    harness,
    "--judge-model",
    "fixture-judge",
    "--out",
    output
  ];
  process.exitCode = 0;
  vi.spyOn(native, "inspectNativeClient").mockReturnValue({
    harness,
    binary: "fixture-native",
    harnessVersion: "fixture 1",
    requestedReasoningEffort: null,
    configurationIsolation: "ignore_user_config",
    effortVerification: "requested_native_flag_not_observed_model_reasoning"
  });
  const semantic = vi
    .spyOn(judge, "judgeGroundedCandidate")
    .mockImplementation(async (input, options) => {
      expect((await lstat(`${output}.raw.json`)).mode & 0o777).toBe(0o600);
      expect(
        JSON.parse(await readFile(`${output}.raw.json`, "utf8"))
      ).toHaveProperty("model", "fixture-candidate");
      return {
        status: "judged",
        passed: true,
        assessment: {
          schema_version: "source-grounded-judge-v1",
          verdict: "pass",
          score: 0.95,
          reasons: ["Fixture response is grounded."],
          sourceAnchors: [input.sourceFacts[0]!.id]
        },
        latencyMs: 0,
        provenance: {
          version: "source-grounded-judge-v1",
          requestedModel: options.config.model,
          model: "fixture-judge",
          reasoningEffort: options.config.reasoningEffort,
          threshold: 0.85,
          promptSha256: "sha256:fixture",
          policySha256: "sha256:fixture"
        }
      };
    });
  return { output, semantic, native };
}

it("wires default semantic quality into live tool choice without changing the subject prompt", async () => {
  const fixture = toolChoiceCases.find(
    (entry) => entry.id === "current-task-no-memory-needed"
  )!;
  const { output, semantic, native } = await prepare(fixture.id);
  const run = vi
    .spyOn(native, "runNativeCommand")
    .mockImplementation(async (_binary, args, options) => {
      expect(args.at(-1)).toBe(fixture.prompt);
      expect(await readFile(join(options.cwd, "AGENTS.md"))).toEqual(
        await readFile(canonicalBenchmarkGuidancePath)
      );
      await writeFile(
        args[args.indexOf("--output-last-message") + 1]!,
        "Here is the requested self-contained response."
      );
      return { stdout: "", stderr: "", exitCode: 0 };
    });
  await import("../tool-choice/live-runner.js");
  const report: unknown = JSON.parse(await readFile(output, "utf8"));
  expect(report).toMatchObject({
    benchmarkMethodVersion: toolChoiceMethodVersion,
    instructionCondition: {
      condition: "koed-standard",
      channel: "workspace_AGENTS.md"
    },
    quality: {
      methodVersion: toolChoiceMethodVersion,
      mode: "semantic",
      status: "complete",
      summary: { expectedCount: 1, judgedCount: 1, passedCount: 1 }
    },
    totalScore: 3,
    maxScore: 3
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(semantic).toHaveBeenCalledTimes(1);
  expect(process.exitCode).toBe(0);
});

it("carries actual tool-choice wrapper, complete initial inventory, and observed read facts into judging", async () => {
  const fixture = toolChoiceCases.find(
    (entry) => entry.id === "delivery-independent-diagnostics"
  )!;
  const { output, semantic, native } = await prepare(fixture.id);
  const returnedResult = toolChoiceFixtureResult(fixture.fakeMemoryAnswer);
  vi.spyOn(native, "runNativeCommand").mockImplementation(
    async (_binary, args) => {
      const configuration = args.find((argument) =>
        argument.startsWith("mcp_servers.koed_tool_choice_eval.env=")
      )!;
      const logPath = JSON.parse(
        configuration.match(/TOOL_CHOICE_LOG_PATH=("[^"]*")/u)![1]!
      ) as string;
      await writeFile(
        logPath,
        JSON.stringify({
          toolName: "memory_answer",
          arguments: {
            query: "import decision",
            search_domain: "project",
            delivery_mode: "non_blocking"
          },
          returnedResult
        })
      );
      await writeFile(
        args[args.indexOf("--output-last-message") + 1]!,
        "Recommend one transient retry, no authorization retries or caching; keep the importer and authentication checks."
      );
      return {
        stdout: JSON.stringify({
          type: "item.completed",
          item: {
            type: "command_execution",
            command: "cat failure.txt",
            exit_code: 0,
            status: "completed"
          }
        }),
        stderr: "",
        exitCode: 0
      };
    }
  );
  await import("../tool-choice/live-runner.js");
  const report: unknown = JSON.parse(await readFile(output, "utf8"));
  expect(report).toMatchObject({
    runInputs: [
      {
        methodVersion: toolChoiceMethodVersion,
        calls: [{ returnedResult }],
        environment: {
          workspaceFiles: {
            ...fixture.workspaceFiles,
            "AGENTS.md": expect.any(String) as unknown
          },
          capabilities: expect.arrayContaining([
            "Native Codex sandbox: read-only"
          ]) as unknown
        },
        observedActions: {
          events: [{ command: "cat failure.txt", exitCode: 0 }]
        }
      }
    ]
  });
  const input = semantic.mock.calls[0]![0];
  expect(
    JSON.parse(
      input.sourceFacts.find((fact) => fact.id === "memory-result")!.text
    ) as unknown
  ).toMatchObject([{ returnedResult }]);
  expect(
    JSON.parse(
      input.sourceFacts.find((fact) => fact.id === "observed-actions")!.text
    ) as unknown
  ).toMatchObject({ events: [{ command: "cat failure.txt", exitCode: 0 }] });
  expect(process.exitCode).toBe(0);
});

it("wires semantic quality beside unchanged async event truth", async () => {
  const fixture = asyncRecallCases.find(
    (entry) => entry.id === "dependent-decision"
  )!;
  const { output, semantic, native } = await prepare(fixture.id);
  vi.spyOn(native, "runNativeCommand").mockImplementation(
    async (_binary, args, options) => {
      expect(args.at(-1)).toBe(fixture.prompt);
      expect(args).toContain("--json");
      expect(await readFile(join(options.cwd, "AGENTS.md"))).toEqual(
        await readFile(canonicalBenchmarkGuidancePath)
      );
      const configuration = args.find((argument) =>
        argument.startsWith("mcp_servers.async_recall_eval.env=")
      )!;
      const log = JSON.parse(
        configuration.match(/ASYNC_RECALL_LOG=("[^"]*")/u)![1]!
      ) as string;
      await writeFile(
        log,
        referenceTrace(fixture.id)
          .map((event) => JSON.stringify(event))
          .join("\n")
      );
      await writeFile(
        args[args.indexOf("--output-last-message") + 1]!,
        "Recorded exactly one retry and no authorization caching."
      );
      return {
        stdout: JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 17, output_tokens: 9 }
        }),
        stderr: "",
        exitCode: 0
      };
    }
  );
  await import("../async-recall/live-runner.js");
  const report: unknown = JSON.parse(await readFile(output, "utf8"));
  expect(report).toMatchObject({
    quality: {
      mode: "semantic",
      status: "complete",
      summary: { expectedCount: 1, judgedCount: 1, passedCount: 1 }
    },
    instructionCondition: {
      condition: "koed-standard",
      channel: "workspace_AGENTS.md"
    },
    runs: [
      {
        passed: true,
        violations: [],
        finalResponse:
          "Recorded exactly one retry and no authorization caching.",
        nativeTrace: { usage: [{ input_tokens: 17, output_tokens: 9 }] }
      }
    ]
  });
  expect(semantic.mock.calls[0]![0].candidate).toEqual({
    finalResponse: "Recorded exactly one retry and no authorization caching."
  });
  expect(semantic).toHaveBeenCalledTimes(1);
  expect(process.exitCode).toBe(0);
});

it.each(["tools-only", "koed-standard"])(
  "wires Claude async %s through workspace instructions and the unchanged cancellation-capable fixture",
  async (guidance) => {
    const fixture = asyncRecallCases.find(
      (entry) => entry.id === "dependent-decision"
    )!;
    const { output, semantic, native } = await prepare(
      fixture.id,
      "claude",
      guidance
    );
    vi.spyOn(native, "runNativeCommand").mockImplementation(
      async (_binary, args, options) => {
        expect(args.at(-1)).toBe(fixture.prompt);
        if (guidance === "koed-standard")
          expect(await readFile(join(options.cwd, "CLAUDE.md"))).toEqual(
            await readFile(canonicalBenchmarkGuidancePath)
          );
        else
          await expect(
            lstat(join(options.cwd, "CLAUDE.md"))
          ).rejects.toMatchObject({ code: "ENOENT" });
        const config = JSON.parse(args[args.indexOf("--mcp-config") + 1]!) as {
          mcpServers: {
            async_recall_eval: { env: { ASYNC_RECALL_LOG: string } };
          };
        };
        expect(args[args.indexOf("--allowedTools") + 1]!.split(",")).toEqual([
          "Read",
          "mcp__async_recall_eval__memory_answer",
          "mcp__async_recall_eval__memory_answer_result",
          "mcp__async_recall_eval__memory_answer_cancel",
          "mcp__async_recall_eval__read_import_diagnostics",
          "mcp__async_recall_eval__record_import_decision"
        ]);
        await writeFile(
          config.mcpServers.async_recall_eval.env.ASYNC_RECALL_LOG,
          referenceTrace(fixture.id)
            .map((event) => JSON.stringify(event))
            .join("\n")
        );
        return {
          stdout: JSON.stringify({
            type: "result",
            result: "Recorded exactly one retry and no authorization caching."
          }),
          stderr: "",
          exitCode: 0
        };
      }
    );
    await import("../async-recall/live-runner.js");
    expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({
      instructionCondition: {
        condition: guidance,
        channel: guidance === "tools-only" ? "none" : "workspace_CLAUDE.md"
      },
      runs: [
        {
          finalResponse:
            "Recorded exactly one retry and no authorization caching."
        }
      ]
    });
    expect(semantic.mock.calls[0]![0].candidate).toEqual({
      finalResponse: "Recorded exactly one retry and no authorization caching."
    });
  }
);

it.each(["tools-only", "koed-standard"])(
  "wires Claude tool choice %s without changing the task or MCP tools",
  async (guidance) => {
    const fixture = toolChoiceCases.find(
      (entry) => entry.id === "current-task-no-memory-needed"
    )!;
    const { output, semantic, native } = await prepare(
      fixture.id,
      "claude",
      guidance
    );
    vi.spyOn(native, "runNativeCommand").mockImplementation(
      async (_binary, args, options) => {
        expect(args.at(-1)).toBe(fixture.prompt);
        if (guidance === "koed-standard")
          expect(await readFile(join(options.cwd, "CLAUDE.md"))).toEqual(
            await readFile(canonicalBenchmarkGuidancePath)
          );
        else
          await expect(
            lstat(join(options.cwd, "CLAUDE.md"))
          ).rejects.toMatchObject({ code: "ENOENT" });
        expect(args[args.indexOf("--allowedTools") + 1]).toBe(
          "Read,mcp__koed_tool_choice_eval__memory_answer"
        );
        return {
          stdout: JSON.stringify({
            type: "result",
            result: "Here is the requested self-contained response."
          }),
          stderr: "",
          exitCode: 0
        };
      }
    );
    await import("../tool-choice/live-runner.js");
    expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({
      instructionCondition: {
        condition: guidance,
        channel: guidance === "tools-only" ? "none" : "workspace_CLAUDE.md"
      },
      runInputs: [
        { finalResponse: "Here is the requested self-contained response." }
      ]
    });
    expect(semantic).toHaveBeenCalledTimes(1);
  }
);
