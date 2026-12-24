import { resolveLcmSummaryWorkerConfig } from "@koed-labs/mcp-server";
import { lcmSummaryOptionValue } from "./cli-options.js";
import type { LcmSummarySemanticJudgeConfig } from "./semantic-judge.js";

export function resolveLcmSummaryBenchmarkCliConfig(
  args: string[],
  env: NodeJS.ProcessEnv = process.env
) {
  const value = (name: string) => lcmSummaryOptionValue(args, name);
  const provider =
    env.MEMORY_LCM_SUMMARY_PROVIDER?.trim().toLowerCase() || "codex";
  const codex = value("--codex");
  const claude = value("--claude");
  const judgeCodex = value("--judge-codex");
  const semanticJudge = !args.includes("--deterministic-only");
  if (!semanticJudge && args.includes("--semantic-judge"))
    throw new Error("--semantic-judge conflicts with --deterministic-only");
  const judgeModel = value("--judge-model");
  const judgeReasoningEffort = value("--judge-reasoning-effort");
  if (codex && provider !== "codex")
    throw new Error(
      "--codex selects a Codex generator; use --claude for a Claude generator or --judge-codex for the Codex semantic judge"
    );
  if (claude && provider !== "claude")
    throw new Error("--claude requires MEMORY_LCM_SUMMARY_PROVIDER=claude");
  if (
    !semanticJudge &&
    (judgeCodex ||
      judgeModel ||
      judgeReasoningEffort ||
      value("--judge-threshold"))
  )
    throw new Error("Judge options conflict with --deterministic-only");
  if (semanticJudge && provider !== "codex" && !judgeModel)
    throw new Error(
      "Non-Codex generation requires an explicit Codex --judge-model"
    );

  const model = value("--model");
  const reasoningEffort = value("--reasoning-effort");
  const generatorConfig = resolveLcmSummaryWorkerConfig(env, {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(codex || claude ? { executablePath: (codex ?? claude)! } : {})
  });
  let judgeConfig: LcmSummarySemanticJudgeConfig | undefined;
  if (semanticJudge) {
    const judgeOverrides = {
      model: judgeModel ?? generatorConfig.model,
      reasoningEffort: judgeReasoningEffort ?? "medium"
    };
    const judgeWorker = resolveLcmSummaryWorkerConfig(env, {
      provider: "codex",
      aiClientInstanceId: "codex.default",
      ...judgeOverrides,
      ...(judgeCodex ? { executablePath: judgeCodex } : {})
    });
    judgeConfig = {
      appServerBinary: judgeWorker.executablePath,
      model: judgeWorker.model,
      reasoningEffort: judgeWorker.reasoningEffort,
      timeoutMs: generatorConfig.timeoutMs,
      maxAttempts: 1,
      retryDelayMs: 0,
      cwd: generatorConfig.cwd,
      env: judgeWorker.env
    };
  }
  return { generatorConfig, judgeConfig, semanticJudge };
}
