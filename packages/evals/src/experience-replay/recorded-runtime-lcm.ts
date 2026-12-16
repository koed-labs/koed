import { countTokensForModel } from "@koed-labs/core";
import { randomUUID } from "node:crypto";
import type { ActorContext, MemorySourceRepository } from "@koed-labs/db";
import {
  executeLcmSummaryNode,
  LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
  loadPrompt,
  resolveLcmSummaryWorkerConfig,
  runLcmSummary,
  type LcmSummaryRunner,
  type LcmSummaryWorkerConfig
} from "@koed-labs/mcp-server";
import type { ResolvedExperienceReplayConfig } from "./core/index.js";
import type { ScheduledLcmJobAttestation } from "./local-product-adapter.js";

export interface RecordedLcmJobRunnerOptions {
  config: {
    lcm_summary: ResolvedExperienceReplayConfig["lcm_summary"];
    timeouts: Pick<
      ResolvedExperienceReplayConfig["timeouts"],
      "preparation_seconds"
    >;
    admission: Pick<
      ResolvedExperienceReplayConfig["admission"],
      "max_input_tokens_per_call"
    >;
  };
  environment: NodeJS.ProcessEnv;
  runner?: LcmSummaryRunner;
  onNativePromptAttempt?: (
    attempt: RecordedLcmNativePromptAttempt
  ) => Promise<void>;
}

export interface RecordedLcmNativePromptAttempt {
  attemptId: string;
  nodeId: string;
  status: "returned" | "failed";
  model: string;
  promptVersion: string;
  measuredUsage: ReturnType<typeof usage> | null;
}

const usage = (result: Awaited<ReturnType<LcmSummaryRunner>>) => {
  const measured = result.tokenUsage?.total ?? result.tokenUsage?.last;
  const inputTokens = measured?.inputTokens;
  const outputTokens = measured?.outputTokens;
  if (
    !Number.isSafeInteger(inputTokens) ||
    (inputTokens as number) < 0 ||
    !Number.isSafeInteger(outputTokens) ||
    (outputTokens as number) < 0
  ) {
    throw new Error("Codex LCM result lacks measured input/output token usage");
  }
  return {
    scope: result.tokenUsage?.total
      ? ("cumulative-total" as const)
      : ("last-only" as const),
    inputTokens: inputTokens as number,
    outputTokens: outputTokens as number,
    cachedInputTokens:
      Number.isSafeInteger(measured?.cachedInputTokens) &&
      measured!.cachedInputTokens! >= 0
        ? measured!.cachedInputTokens!
        : null,
    cacheWriteInputTokens: (() => {
      const value = (measured as Record<string, unknown> | undefined)
        ?.cacheWriteInputTokens;
      return Number.isSafeInteger(value) && (value as number) >= 0
        ? (value as number)
        : null;
    })(),
    reasoningOutputTokens:
      Number.isSafeInteger(measured?.reasoningOutputTokens) &&
      measured!.reasoningOutputTokens! >= 0
        ? measured!.reasoningOutputTokens!
        : null
  };
};

const createNodes = async (
  repository: MemorySourceRepository,
  actor: ActorContext,
  scheduledEventIds: readonly string[],
  signal?: AbortSignal
): Promise<string[]> => {
  if (scheduledEventIds.length === 0) {
    return [];
  }
  const observedPending = new Set<string>();
  const nodeIds: string[] = [];
  while (true) {
    signal?.throwIfAborted();
    const scopes = await repository.listPendingLcmDispatchScopes({
      ownerUserId: actor.userId
    });
    const pendingIds = scopes.flatMap((scope) => scope.pendingMemoryEventIds);
    if (pendingIds.length === 0) {
      break;
    }
    if (pendingIds.some((eventId) => observedPending.has(eventId))) {
      throw new Error("Recorded LCM dispatch repeated pending work");
    }
    for (const eventId of pendingIds) {
      observedPending.add(eventId);
    }
    for (const scope of scopes) {
      signal?.throwIfAborted();
      const created = await repository.createLcmNodes(actor, {
        visibility: scope.visibility,
        workClass: scope.workClass,
        force: true
      });
      const createdNodeIds = [
        ...created.leafNodeIds,
        ...(created.rollupNodeId ? [created.rollupNodeId] : [])
      ];
      if (createdNodeIds.length === 0) {
        throw new Error("Recorded LCM worker made no dispatch progress");
      }
      nodeIds.push(...createdNodeIds);
    }
  }
  return nodeIds;
};

export const createRecordedLcmJobRunner = ({
  config,
  environment,
  runner = runLcmSummary,
  onNativePromptAttempt
}: RecordedLcmJobRunnerOptions) => {
  if (
    config.lcm_summary.output_schema_version !==
    LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
  ) {
    throw new Error(
      `Recorded LCM output schema must be ${LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION}`
    );
  }
  const productionPromptVersions = (
    [
      "lcm-summary-leaf",
      "lcm-summary-rollup",
      "lcm-summary-partial",
      "lcm-summary-reduce"
    ] as const
  ).map((promptId) => loadPrompt(promptId, { env: environment }).version);
  if (
    productionPromptVersions.some(
      (version) => version !== config.lcm_summary.prompt_version
    )
  ) {
    throw new Error(
      "Recorded LCM prompt version does not match the production prompt bundle"
    );
  }
  const workerConfig: LcmSummaryWorkerConfig = resolveLcmSummaryWorkerConfig(
    environment,
    {
      provider: "codex",
      model: config.lcm_summary.model.id,
      reasoningEffort: config.lcm_summary.model.reasoning_effort,
      timeoutMs: config.timeouts.preparation_seconds * 1_000,
      maxPromptTokens: config.admission.max_input_tokens_per_call,
      executablePath: environment.MEMORY_CODEX_APP_SERVER_BINARY
    }
  );

  return async ({
    repository,
    actor,
    scheduledEventIds,
    signal
  }: {
    repository: MemorySourceRepository;
    actor: ActorContext;
    scheduledEventIds: readonly string[];
    signal?: AbortSignal;
  }): Promise<ScheduledLcmJobAttestation> => {
    signal?.throwIfAborted();
    if (scheduledEventIds.length === 0) {
      return {
        nodeIds: [],
        model: config.lcm_summary.model.id,
        promptVersion: config.lcm_summary.prompt_version,
        inputTokens: 0,
        outputTokens: 0
      };
    }
    const persistenceAbort = new AbortController();
    const invocationSignal = signal
      ? AbortSignal.any([signal, persistenceAbort.signal])
      : persistenceAbort.signal;
    await createNodes(repository, actor, scheduledEventIds, invocationSignal);
    const invocationConfig = { ...workerConfig, signal: invocationSignal };
    const nodeIds: string[] = [];
    const processedNodeIds = new Set<string>();
    let inputTokens = 0;
    let outputTokens = 0;
    const nativePromptUsage: NonNullable<
      ScheduledLcmJobAttestation["nativePromptUsage"]
    > = [];
    let nativePromptAttemptCount = 0;
    let nativePromptUsageComplete = true;
    while (true) {
      invocationSignal.throwIfAborted();
      const pending = await repository.listLcmNodesNeedingSummaries(actor, {
        limit: 50
      });
      if (pending.length === 0) break;
      if (pending.some((node) => processedNodeIds.has(node.id))) {
        throw new Error("Recorded LCM summary queue repeated pending work");
      }
      for (const node of pending) {
        invocationSignal.throwIfAborted();
        processedNodeIds.add(node.id);
        const observedResults: Awaited<ReturnType<LcmSummaryRunner>>[] = [];
        const trackedRunner: LcmSummaryRunner = async (...args) => {
          invocationSignal.throwIfAborted();
          nativePromptAttemptCount += 1;
          let result: Awaited<ReturnType<LcmSummaryRunner>> | undefined;
          let providerFailure: unknown;
          let failed = false;
          try {
            result = await runner(...args);
            observedResults.push(result);
          } catch (error) {
            failed = true;
            providerFailure = error;
            if (error && typeof error === "object" && "tokenUsage" in error) {
              result = {
                text: "",
                model: workerConfig.model,
                tokenUsage: error.tokenUsage as Awaited<
                  ReturnType<LcmSummaryRunner>
                >["tokenUsage"]
              };
              observedResults.push(result);
            } else nativePromptUsageComplete = false;
          }
          let measuredUsage: RecordedLcmNativePromptAttempt["measuredUsage"] =
            null;
          try {
            if (result) measuredUsage = usage(result);
          } catch {
            nativePromptUsageComplete = false;
          }
          try {
            await onNativePromptAttempt?.({
              attemptId: randomUUID(),
              nodeId: node.id,
              status: failed ? "failed" : "returned",
              model: config.lcm_summary.model.id,
              promptVersion: config.lcm_summary.prompt_version,
              measuredUsage
            });
          } catch (persistenceFailure) {
            const failure = failed
              ? new AggregateError(
                  [providerFailure, persistenceFailure],
                  "LCM attempt usage persistence failed"
                )
              : persistenceFailure;
            persistenceAbort.abort(failure);
            throw failure;
          }
          if (failed) throw providerFailure;
          return result!;
        };
        const execution = await executeLcmSummaryNode(
          node,
          invocationConfig,
          trackedRunner,
          undefined,
          () => invocationSignal.throwIfAborted()
        );
        invocationSignal.throwIfAborted();
        const structured = execution.result.structuredSummary;
        if (!structured) {
          throw new Error("Recorded LCM result lacks a structured summary");
        }
        for (const promptResult of observedResults) {
          const measured = usage(promptResult);
          nativePromptUsage.push(measured);
          inputTokens += measured.inputTokens;
          outputTokens += measured.outputTokens;
        }
        await repository.updateLcmNodeSummary({
          nodeId: node.id,
          summaryText: structured.summary_text,
          summaryModel: execution.result.model,
          summaryPromptVersion: config.lcm_summary.prompt_version,
          summaryTokenEstimate: countTokensForModel(structured.summary_text, {
            model: workerConfig.model
          }).tokens,
          summaryStructuredJson: structured,
          summaryStructuredSchemaVersion: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
        });
        nodeIds.push(node.id);
      }
    }
    return {
      nodeIds,
      model: config.lcm_summary.model.id,
      promptVersion: config.lcm_summary.prompt_version,
      inputTokens,
      outputTokens,
      nativePromptUsage,
      nativePromptAttemptCount,
      nativePromptUsageComplete
    };
  };
};
