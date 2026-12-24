import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadPrompt, runLcmSummary } from "@koed-labs/mcp-server";
import { scoreLcmSummaryRun } from "./benchmark.js";
import { resolveLcmSummaryBenchmarkCliConfig } from "./cli-config.js";
import {
  buildLcmSummarySemanticJudgePrompt,
  judgeLcmSummaryRun
} from "./semantic-judge.js";
import { mustCase, passingJudgeOutput, passingOutput } from "./test-helpers.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-lcm-clients-"));
  roots.push(root);
  const env = {
    HOME: root,
    CODEX_HOME: path.join(root, "empty-codex-home"),
    KOED_HOME: root,
    PATH: process.env.PATH
  };
  return { root, env };
}

async function executable(root: string, name: string, source: string) {
  const binary = path.join(root, name);
  await writeFile(binary, `#!${process.execPath}\n${source}`);
  await chmod(binary, 0o700);
  return binary;
}

it("retains Codex generator --codex compatibility and allows an independently selected judge", async () => {
  const { env } = await fixture();
  const config = resolveLcmSummaryBenchmarkCliConfig(
    [
      "--codex",
      "generator-codex",
      "--model",
      "generator-model",
      "--reasoning-effort",
      "max",
      "--semantic-judge",
      "--judge-model",
      "judge-model",
      "--judge-codex",
      "judge-codex",
      "--judge-reasoning-effort",
      "medium"
    ],
    env
  );
  expect(config.generatorConfig).toMatchObject({
    provider: "codex",
    executablePath: "generator-codex",
    model: "generator-model",
    reasoningEffort: "max"
  });
  expect(config.judgeConfig).toMatchObject({
    appServerBinary: "judge-codex",
    model: "judge-model",
    reasoningEffort: "medium"
  });
  expect(
    resolveLcmSummaryBenchmarkCliConfig(["--codex", "generator-only"], {
      ...env,
      MEMORY_CODEX_APP_SERVER_BINARY: "discovered-judge"
    }).judgeConfig?.appServerBinary
  ).toBe("discovered-judge");
});

it("defaults to a separate semantic judge with medium effort, or explicitly skips semantic assessment", async () => {
  const { env } = await fixture();
  const config = resolveLcmSummaryBenchmarkCliConfig(
    [
      "--codex",
      "generator",
      "--model",
      "candidate",
      "--reasoning-effort",
      "max"
    ],
    { ...env, MEMORY_CODEX_APP_SERVER_BINARY: "judge-discovered" }
  );
  expect(config.semanticJudge).toBe(true);
  expect(config.judgeConfig).toMatchObject({
    appServerBinary: "judge-discovered",
    model: "candidate",
    reasoningEffort: "medium",
    maxAttempts: 1
  });
  expect(
    resolveLcmSummaryBenchmarkCliConfig(["--deterministic-only"], env)
  ).toMatchObject({ semanticJudge: false, judgeConfig: undefined });
  expect(() =>
    resolveLcmSummaryBenchmarkCliConfig(
      ["--semantic-judge", "--deterministic-only"],
      env
    )
  ).toThrow("conflicts");
});

it("discovers a separate product Codex judge for Claude generation and rejects contradictory flags", async () => {
  const { env } = await fixture();
  const claudeEnv = {
    ...env,
    MEMORY_LCM_SUMMARY_PROVIDER: "claude",
    MEMORY_CODEX_APP_SERVER_BINARY: "discovered-codex"
  };
  const args = [
    "--claude",
    "generator-claude",
    "--semantic-judge",
    "--judge-model",
    "codex-judge-model"
  ];
  const config = resolveLcmSummaryBenchmarkCliConfig(args, claudeEnv);
  expect(config.generatorConfig).toMatchObject({
    provider: "claude",
    executablePath: "generator-claude"
  });
  expect(config.judgeConfig).toMatchObject({
    appServerBinary: "discovered-codex",
    model: "codex-judge-model"
  });
  expect(() =>
    resolveLcmSummaryBenchmarkCliConfig(
      [...args, "--codex", "wrong-generator"],
      claudeEnv
    )
  ).toThrow("--codex selects a Codex generator");
  expect(() =>
    resolveLcmSummaryBenchmarkCliConfig(["--claude", "wrong-generator"], env)
  ).toThrow("--claude requires");
  expect(() =>
    resolveLcmSummaryBenchmarkCliConfig(
      ["--deterministic-only", "--judge-codex", "judge"],
      env
    )
  ).toThrow("Judge options conflict");
  expect(() =>
    resolveLcmSummaryBenchmarkCliConfig(
      ["--claude", "generator", "--semantic-judge"],
      claudeEnv
    )
  ).toThrow("explicit Codex --judge-model");
});

it("binds production Claude SDK generator arguments/instructions and Codex judge RPC to their own native subprocesses", async () => {
  const { root, env } = await fixture();
  const prompts = path.join(root, "role-prompts");
  await mkdir(path.join(prompts, "ai-client"), { recursive: true });
  await writeFile(
    path.join(prompts, "ai-client/worker-developer.md"),
    "---\nid: ai-client-worker-developer\nversion: offline-v1\n---\nROLE_SPECIFIC_JUDGE_DEVELOPER_BODY\n"
  );
  const claudeLog = path.join(root, "claude-wire.jsonl");
  const codexLog = path.join(root, "codex-wire.jsonl");
  const claude = await executable(
    root,
    "fixture-claude",
    `
    const fs = require('node:fs');
    const send = (message) => console.log(JSON.stringify(message));
    const log = (message) => fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(message) + '\\n');
    log({ argv: process.argv.slice(2) });
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const message = JSON.parse(line); log(message);
      if (message.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], agents: [], models: [] } } });
      if (message.type === 'user') send({ type: 'result', subtype: 'success', is_error: false, result: '{}', session_id: '00000000-0000-4000-8000-000000000001', duration_ms: 0, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [], stop_reason: 'end_turn', uuid: '00000000-0000-4000-8000-000000000002' });
    });
  `
  );
  const codex = await executable(
    root,
    "fixture-codex",
    `
    const fs = require('node:fs');
    const send = (message) => console.log(JSON.stringify(message));
    fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const message = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(message) + '\\n');
      if (message.method === 'initialize') send({ id: message.id, result: { userAgent: 'fixture', platformFamily: 'unix', platformOs: 'linux' } });
      if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'fixture-thread' } } });
      if (message.method === 'turn/start') {
        send({ id: message.id, result: { turn: { id: 'fixture-turn', status: 'inProgress' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'fixture-thread', turnId: 'fixture-turn', itemId: 'fixture-message', delta: ${JSON.stringify(passingJudgeOutput())} } });
        send({ method: 'turn/completed', params: { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed', items: [], error: null } } });
      }
    });
  `
  );
  const { generatorConfig, judgeConfig } = resolveLcmSummaryBenchmarkCliConfig(
    [
      "--claude",
      claude,
      "--model",
      "claude-fixture-model",
      "--reasoning-effort",
      "high",
      "--semantic-judge",
      "--judge-model",
      "codex-fixture-model",
      "--judge-reasoning-effort",
      "max",
      "--judge-codex",
      codex
    ],
    {
      ...env,
      KOED_PROMPT_DIR: prompts,
      MEMORY_LCM_SUMMARY_PROVIDER: "claude",
      MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: "1"
    }
  );
  const generated = await runLcmSummary(
    "SYNTHETIC_GENERATOR_SOURCE",
    { ...generatorConfig, cwd: root },
    5_000
  );
  expect(generated.text).toBe("{}");
  const benchmarkCase = mustCase("accepted-decision-ai-client-synthesis");
  const score = scoreLcmSummaryRun(benchmarkCase, {
    caseId: benchmarkCase.id,
    runIndex: 0,
    output: passingOutput(benchmarkCase)
  });
  const judged = await judgeLcmSummaryRun(benchmarkCase, score, {
    config: { ...judgeConfig!, cwd: root, timeoutMs: 5_000 }
  });
  expect(judged.status).toBe("judged");
  const defaultPromptJudgment = await judgeLcmSummaryRun(benchmarkCase, score, {
    config: {
      ...judgeConfig!,
      env: { ...judgeConfig!.env, KOED_PROMPT_DIR: undefined }
    },
    runner: async () => ({ text: passingJudgeOutput(), model: "offline-judge" })
  });
  expect(defaultPromptJudgment.judgment.provenance.policySha256).not.toBe(
    judged.judgment.provenance.policySha256
  );
  const claudeEvents = (await readFile(claudeLog, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          argv?: string[];
          type?: string;
          request?: { subtype?: string; systemPrompt?: string[] };
          message?: { content?: { type: string; text: string }[] };
        }
    );
  expect(claudeEvents[0]?.argv).toEqual(
    expect.arrayContaining([
      "--model",
      "claude-fixture-model",
      "--effort",
      "high"
    ])
  );
  const initialize = claudeEvents.find(
    (event) => event.request?.subtype === "initialize"
  );
  expect(initialize?.request?.systemPrompt?.[0]).toBe(
    loadPrompt("ai-client-lcm-summary-base", { env: generatorConfig.env }).body
  );
  expect(
    claudeEvents.find((event) => event.type === "user")?.message?.content
  ).toEqual([{ type: "text", text: "SYNTHETIC_GENERATOR_SOURCE" }]);
  const codexEvents = (await readFile(codexLog, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          argv?: string[];
          method?: string;
          params?: Record<string, unknown>;
        }
    );
  expect(codexEvents[0]?.argv).toContain("app-server");
  expect(
    codexEvents.find((event) => event.method === "thread/start")?.params
  ).toMatchObject({
    model: "codex-fixture-model",
    baseInstructions: loadPrompt("ai-client-eval-base", {
      env: judgeConfig!.env
    }).body,
    developerInstructions: "ROLE_SPECIFIC_JUDGE_DEVELOPER_BODY"
  });
  expect(
    codexEvents.find((event) => event.method === "turn/start")?.params
  ).toMatchObject({
    model: "codex-fixture-model",
    effort: "max",
    input: [
      {
        type: "text",
        text: buildLcmSummarySemanticJudgePrompt({
          benchmarkCase,
          summary: score.parsedSummary!,
          threshold: 0.85
        }),
        text_elements: []
      }
    ]
  });
  const codexGenerator = resolveLcmSummaryBenchmarkCliConfig(
    [
      "--codex",
      codex,
      "--model",
      "codex-generator-model",
      "--reasoning-effort",
      "medium"
    ],
    env
  ).generatorConfig;
  await runLcmSummary(
    "SYNTHETIC_CODEX_GENERATOR_SOURCE",
    { ...codexGenerator, cwd: root },
    5_000
  );
  const generatorEvents = (await readFile(codexLog, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          method?: string;
          params?: Record<string, unknown>;
        }
    );
  expect(
    generatorEvents.filter((event) => event.method === "thread/start").at(-1)
      ?.params
  ).toMatchObject({
    model: "codex-generator-model",
    baseInstructions: loadPrompt("ai-client-lcm-summary-base", {
      env: codexGenerator.env
    }).body
  });
  expect(
    generatorEvents.filter((event) => event.method === "turn/start").at(-1)
      ?.params
  ).toMatchObject({
    model: "codex-generator-model",
    effort: "medium",
    input: [
      {
        type: "text",
        text: "SYNTHETIC_CODEX_GENERATOR_SOURCE",
        text_elements: []
      }
    ]
  });
});
