import { readFile } from "node:fs/promises";
import pg from "pg";
import {
  isSubscriptionExhausted,
  parseSubscriptionQuotaEvent,
  type SubscriptionQuotaSignal
} from "../benchmark/subscription-quota.js";
import {
  capturePrivateEvidenceReferenceAudit,
  type PrivateEvidenceReferenceAuditTarget
} from "./evidence-reference-audit.js";
import {
  capturePrivateMemoryBudgetReceipt,
  type PrivateMemoryBudgetReceiptTarget
} from "./memory-budget-receipt.js";
import type { HarborExecutionAdapterOptions } from "./harbor-execution-adapter.js";
import type {
  AttemptTelemetryIdentity,
  TelemetryEnvelope
} from "./telemetry.js";
import type { BridgeCallTelemetry } from "./bridge-telemetry.js";
import type { ExperienceReplayCodexAuthMode } from "./core/index.js";
import { conditionUsesKoed } from "./core/index.js";
import { nativeUsageTotals, priceNativeUsage } from "./core/native-usage.js";
import {
  projectHelperExecutions,
  summarizeHelperUsage,
  type HelperUsage
} from "./core/helper-usage.js";
import {
  collectMemoryAnswerDiagnostics,
  projectAuthorizedMemoryAnswerQuestion,
  MAX_MEMORY_ANSWER_DIAGNOSTICS,
  MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS
} from "./core/memory-answer-diagnostics.js";

export const MEMORY_ANSWER_DIAGNOSTIC_READ_TIMEOUT_MS = 2_000;
const DIAGNOSTIC_READ_BUDGET_MS = 10_000;

export function helperSubscriptionExhaustion(
  executions: unknown
): SubscriptionQuotaSignal | undefined {
  if (!Array.isArray(executions)) return;
  for (const value of executions.slice(0, 10000)) {
    if (!value || typeof value !== "object") continue;
    const execution = value as Record<string, unknown>;
    if (execution.provider !== "codex" && execution.provider !== "claude")
      continue;
    const events = Array.isArray(execution.rawEvents)
      ? execution.rawEvents.slice(0, 2000)
      : [];
    for (const value of events) {
      if (!value || typeof value !== "object") continue;
      const event = value as Record<string, unknown>;
      const params =
        event.params && typeof event.params === "object"
          ? (event.params as Record<string, unknown>)
          : {};
      const turn =
        params.turn && typeof params.turn === "object"
          ? (params.turn as Record<string, unknown>)
          : {};
      const diagnostic =
        event.method === "error"
          ? { type: "error", error: params.error }
          : event.method === "turn/completed" && turn.error
            ? { type: "error", error: turn.error }
            : event;
      const observedAt =
        typeof event.observedAt === "string" &&
        Number.isFinite(Date.parse(event.observedAt))
          ? new Date(event.observedAt).toISOString()
          : undefined;
      const signal = parseSubscriptionQuotaEvent(
        execution.provider,
        diagnostic,
        observedAt
      ).find(isSubscriptionExhausted);
      if (signal) return signal;
    }
    if (
      execution.status === "failed" &&
      typeof execution.errorMessage === "string"
    ) {
      const signal = parseSubscriptionQuotaEvent(execution.provider, {
        type: "error",
        message: execution.errorMessage
      }).find(isSubscriptionExhausted);
      if (signal) return signal;
    }
  }
}

type Collector = NonNullable<
  HarborExecutionAdapterOptions["collectReplayTelemetry"]
>;
type Observers = Awaited<ReturnType<Collector>>;

export interface RecordedAttemptObservation {
  identity: AttemptTelemetryIdentity;
  databaseUrl?: string;
  ownerUserId?: string;
  apiPid?: number;
  runtimePid?: number;
  bridge?: () => BridgeCallTelemetry;
  readMemoryQuestion?: (questionId: string) => Promise<unknown>;
  privateEvidenceReferenceAudit?: PrivateEvidenceReferenceAuditTarget;
  privateMemoryBudgetReceipt?: PrivateMemoryBudgetReceiptTarget;
  embeddings?: () => {
    calls: number;
    tokens: number | null;
    durationMs: number;
  };
}

export interface RecordedReplayTelemetryOptions {
  authMode: ExperienceReplayCodexAuthMode;
  workflowModels: Readonly<
    Record<"mcp_memory_answer" | "lcm_summary" | "session_title", string>
  >;
  prices: Readonly<
    Record<
      string,
      {
        uncached_input_usd_per_million: number;
        cached_input_usd_per_million: number;
        output_usd_per_million: number;
      }
    >
  >;
}

/** Flat caller-supplied budget estimate only; not authoritative API pricing. */
export const recordedAdmissionCostEstimate = (
  tokens: { input: number; cachedInput: number; output: number },
  price: RecordedReplayTelemetryOptions["prices"][string]
): number =>
  (Math.max(0, tokens.input - tokens.cachedInput) *
    price.uncached_input_usd_per_million +
    tokens.cachedInput * price.cached_input_usd_per_million +
    tokens.output * price.output_usd_per_million) /
  1_000_000;

export const reconcileMemoryAnswerInteractionCounts = (
  bridge: Pick<
    BridgeCallTelemetry,
    "mcpCalls" | "mcpFailures" | "memoryAnswerCalls" | "memoryAnswerFailures"
  >,
  persisted: { calls: number; failures: number }
) => {
  for (const [label, value] of Object.entries(persisted)) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`Persisted Memory Answer ${label} count is invalid`);
  }
  if (persisted.failures > persisted.calls)
    throw new Error("Persisted Memory Answer failures exceed calls");
  return {
    mcpCalls: Math.max(bridge.mcpCalls, persisted.calls),
    mcpFailures: Math.max(bridge.mcpFailures, persisted.failures),
    memoryAnswerCalls: Math.max(bridge.memoryAnswerCalls, persisted.calls),
    memoryAnswerFailures: Math.max(
      bridge.memoryAnswerFailures,
      persisted.failures
    )
  };
};

const key = (identity: AttemptTelemetryIdentity): string =>
  JSON.stringify([identity.taskDigest, identity.condition, identity.repeat]);
const observations = new Map<string, RecordedAttemptObservation>();

export const registerRecordedAttemptObservation = (
  observation: RecordedAttemptObservation
): (() => void) => {
  const identityKey = key(observation.identity);
  if (observations.has(identityKey))
    throw new Error("Recorded attempt observation is already registered");
  observations.set(identityKey, observation);
  return () => {
    if (observations.get(identityKey) === observation)
      observations.delete(identityKey);
  };
};

const available = (
  identity: AttemptTelemetryIdentity,
  metrics: Record<string, unknown>
): TelemetryEnvelope => ({ identity, status: "available", metrics });

const rss = async (pid: number | undefined): Promise<number | null> => {
  if (pid === undefined) return null;
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error("Observed process PID is invalid");
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(status);
    if (!match) throw new Error("RSS field is absent");
    return Number(match[1]) * 1024;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw new Error(`Live RSS observation failed for pid ${pid}`, {
      cause: error
    });
  }
};

const zeroWorker = {
  calls: 0,
  failures: 0,
  durationMs: null,
  tokens: { uncachedInput: 0, cachedInput: 0, output: 0, reasoning: 0 },
  costs: {
    providerBilledUsd: null,
    apiEquivalentUsd: 0,
    subscriptionUsd: null
  }
};

const databaseObservers = async (
  identity: AttemptTelemetryIdentity,
  observation: RecordedAttemptObservation,
  options: RecordedReplayTelemetryOptions
): Promise<
  Pick<Observers, "modelWorkflows"> & {
    workerBytes: number | null;
    memoryQuestions: { calls: number; failures: number };
    memoryAnswerDiagnosticRows: readonly unknown[];
    subscriptionQuotaSignals?: SubscriptionQuotaSignal[];
  }
> => {
  if (!observation.databaseUrl || !observation.ownerUserId) {
    if (conditionUsesKoed(identity.condition))
      throw new Error("Recorded Koed attempt lacks its database observation");
    return {
      modelWorkflows: available(identity, {
        memoryAnswer: zeroWorker,
        lcmSummary: zeroWorker,
        sessionTitle: zeroWorker
      }),
      workerBytes: null,
      memoryQuestions: { calls: 0, failures: 0 },
      memoryAnswerDiagnosticRows: []
    };
  }
  const pool = new pg.Pool({
    connectionString: observation.databaseUrl,
    max: 1
  });
  try {
    type UsageRow = {
      workflow_type: string;
      calls: string;
      input_tokens: string;
      cached_input_tokens: string;
      output_tokens: string;
      reasoning_tokens: string;
      model: string | null;
    };
    const usage = await pool.query<UsageRow>(
      `select workflow_type, model,
      count(distinct coalesce(workflow_id, id::text))::text calls,
      case when count(input_tokens)=count(*) then sum(input_tokens) end::text input_tokens,
      case when count(cached_input_tokens)=count(*) then sum(cached_input_tokens) end::text cached_input_tokens,
      case when count(output_tokens)=count(*) then sum(output_tokens) end::text output_tokens,
      case when count(reasoning_output_tokens)=count(*) then sum(reasoning_output_tokens) end::text reasoning_tokens
      from workflow_token_usage where owner_user_id=$1
      and usage_accuracy='provider_reported' and usage_kind='turn_delta'
      group by workflow_type, model`,
      [observation.ownerUserId]
    );
    const questions = await pool.query<{
      calls: string;
      failures: string;
      worker_rss: string | null;
      diagnostics: unknown[];
    }>(
      `with question_rows as materialized (
       select status, local_memory_worker, retrieval, created_at, id
       from memory_questions where owner_user_id=$1 and origin='mcp_memory_answer'
       ), diagnostic_rows as (
       select id as question_id, status as question_status,
       (local_memory_worker->>'contentEncrypted'='true' or retrieval->>'contentEncrypted'='true') as payload_encrypted,
       local_memory_worker->'usedFallback' as used_fallback,
       local_memory_worker->'memoryStatus' as memory_status,
       local_memory_worker->'failureKind' as failure_kind,
       local_memory_worker->'searchCount' as search_count,
       local_memory_worker->'expandCount' as expansion_count,
       local_memory_worker->'candidateCount' as candidate_count,
       retrieval #> '{trace,truncated}' as trace_truncated,
       case when jsonb_typeof(retrieval #> '{trace,attempts}')='array' then
         (select count(*)::integer from jsonb_array_elements(retrieval #> '{trace,attempts}') as entries(value)
          where value ? 'errorClass') end as attempt_error_count,
       case when jsonb_typeof(retrieval #> '{trace,attempts}')='array' then
         (select coalesce(jsonb_agg(value->'errorClass'), '[]'::jsonb) from
          (select value from jsonb_array_elements(retrieval #> '{trace,attempts}')
           with ordinality as entries(value, position)
           where value ? 'errorClass' order by position limit $3) bounded) end as attempt_errors,
       case when jsonb_typeof(retrieval #> '{trace,orderedErrors}')='array' then
         jsonb_array_length(retrieval #> '{trace,orderedErrors}') end as ordered_error_count,
       case when jsonb_typeof(retrieval #> '{trace,orderedErrors}')='array' then
         (select coalesce(jsonb_agg(jsonb_build_object('operation', value->'operation',
          'phase', value->'phase', 'errorClass', value->'errorClass')), '[]'::jsonb) from
          (select value from jsonb_array_elements(retrieval #> '{trace,orderedErrors}')
           with ordinality as entries(value, position)
           order by position limit $3) bounded) end as ordered_errors
       from question_rows order by created_at, id limit $2
       )
       select count(*)::text calls, count(*) filter (where status='error')::text failures,
       max(nullif(local_memory_worker #>> '{appServerExecutions,0,processMetrics,peakRssBytes}','')::bigint)::text worker_rss,
       (select coalesce(jsonb_agg(to_jsonb(diagnostic_rows)), '[]'::jsonb) from diagnostic_rows) as diagnostics
       from question_rows`,
      [
        observation.ownerUserId,
        MAX_MEMORY_ANSWER_DIAGNOSTICS,
        MAX_MEMORY_ANSWER_ERROR_DIAGNOSTICS
      ]
    );
    const byType = new Map<string, UsageRow[]>();
    for (const row of usage.rows) {
      byType.set(row.workflow_type, [
        ...(byType.get(row.workflow_type) ?? []),
        row
      ]);
    }
    const worker = (workflow: string, callsOverride?: number, failures = 0) => {
      const rows = byType.get(workflow) ?? [];
      const expectedModel =
        options.workflowModels[
          workflow as keyof RecordedReplayTelemetryOptions["workflowModels"]
        ];
      if (
        rows.some(
          (row) =>
            row.model !== null &&
            row.model !== expectedModel &&
            !row.model.includes(expectedModel)
        )
      ) {
        throw new Error(`Recorded ${workflow} usage has an unexpected model`);
      }
      const price = options.prices[expectedModel];
      if (!price && rows.length > 0) {
        throw new Error(`Recorded ${workflow} model has no price entry`);
      }
      const sum = (field: keyof (typeof rows)[number]) =>
        rows.length === 0 || rows.some((row) => row[field] === null)
          ? null
          : rows.reduce((total, row) => total + Number(row[field]), 0);
      const input = sum("input_tokens");
      const cached = sum("cached_input_tokens");
      const output = sum("output_tokens");
      // Aggregate DB counters do not establish per-request tier/cache-write TTL,
      // nor does a caller-supplied three-rate admission table establish billing.
      const apiEquivalentUsd =
        callsOverride === 0 && rows.length === 0 ? 0 : null;
      return {
        calls: callsOverride ?? sum("calls"),
        failures,
        durationMs: null,
        tokens: {
          uncachedInput:
            input === null || cached === null || cached > input
              ? null
              : Math.max(0, input - cached),
          cachedInput: cached,
          output,
          reasoning: sum("reasoning_tokens")
        },
        costs: {
          providerBilledUsd: null,
          apiEquivalentUsd,
          subscriptionUsd: null
        }
      };
    };
    const question = questions.rows[0];
    const memoryQuestions = {
      calls: Number(question?.calls ?? 0),
      failures: Number(question?.failures ?? 0)
    };
    const diagnosticRows = [];
    let helperQuotaExhaustion: SubscriptionQuotaSignal | undefined;
    const helperUsage: HelperUsage = {
      schemaVersion: "koed-memory-answer-helper-ledger-v1",
      expectedCalls: memoryQuestions.calls,
      observedCalls: 0,
      attempts: []
    };
    const deadline = Date.now() + DIAGNOSTIC_READ_BUDGET_MS;
    for (const value of (question?.diagnostics ?? []).slice(
      0,
      MAX_MEMORY_ANSWER_DIAGNOSTICS
    )) {
      const row =
        value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : {};
      if (!observation.readMemoryQuestion) {
        diagnosticRows.push(
          row.payload_encrypted === true
            ? {
                question_status: row.question_status,
                diagnostic_read: "not_configured",
                ...(observation.privateMemoryBudgetReceipt
                  ? { budget_receipt: "unavailable" }
                  : {})
              }
            : {
                ...collectMemoryAnswerDiagnostics([row], 1, 1).calls[0]!,
                ...(observation.privateMemoryBudgetReceipt
                  ? { budgetReceipt: "unavailable" as const }
                  : {})
              }
        );
        continue;
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        if (
          typeof row.question_id !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(
            row.question_id
          ) ||
          Date.now() >= deadline
        )
          throw new Error("Memory Question diagnostic read unavailable");
        const response = await Promise.race([
          observation.readMemoryQuestion(row.question_id),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () =>
                reject(new Error("Memory Question diagnostic read timed out")),
              Math.min(
                MEMORY_ANSWER_DIAGNOSTIC_READ_TIMEOUT_MS,
                deadline - Date.now()
              )
            );
          })
        ]);
        const diagnostic = projectAuthorizedMemoryAnswerQuestion(response, {
          questionId: row.question_id,
          ownerUserId: observation.ownerUserId
        });
        const authorizedQuestion = response as {
          question: { localMemoryWorker?: { appServerExecutions?: unknown } };
        };
        const executions = projectHelperExecutions(
          authorizedQuestion.question.localMemoryWorker?.appServerExecutions
        );
        helperQuotaExhaustion ??= helperSubscriptionExhaustion(
          authorizedQuestion.question.localMemoryWorker?.appServerExecutions
        );
        if (executions?.length) {
          helperUsage.observedCalls += 1;
          helperUsage.attempts.push(
            ...executions.map((execution) => ({
              ...execution,
              callOrdinal: helperUsage.observedCalls
            }))
          );
        }
        if (observation.privateEvidenceReferenceAudit) {
          const authorized = response as {
            question: {
              localMemoryWorker?: {
                evidenceReferenceAudit?: unknown;
                rejectedCandidateAudit?: unknown;
              };
            };
          };
          await capturePrivateEvidenceReferenceAudit(
            observation.privateEvidenceReferenceAudit,
            identity,
            row.question_id,
            authorized.question.localMemoryWorker?.evidenceReferenceAudit,
            observation.privateEvidenceReferenceAudit.rejectedCandidatePrivacy
              ? authorized.question.localMemoryWorker?.rejectedCandidateAudit
              : undefined
          );
        }
        const budgetReceipt = observation.privateMemoryBudgetReceipt
          ? await capturePrivateMemoryBudgetReceipt(
              observation.privateMemoryBudgetReceipt,
              identity,
              {
                questionId: row.question_id,
                ownerUserId: observation.ownerUserId!
              },
              response
            )
          : undefined;
        diagnosticRows.push({
          ...diagnostic,
          ...(budgetReceipt ? { budgetReceipt } : {})
        });
      } catch (error) {
        const status =
          error && typeof error === "object" && "status" in error
            ? error.status
            : null;
        diagnosticRows.push({
          question_status: row.question_status,
          diagnostic_read:
            status === 401 || status === 403 ? "denied" : "failed",
          diagnostic_read_status_code: status,
          ...(observation.privateMemoryBudgetReceipt
            ? { budget_receipt: "unavailable" }
            : {})
        });
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
    reconcileMemoryAnswerInteractionCounts(
      {
        mcpCalls: 0,
        mcpFailures: 0,
        memoryAnswerCalls: 0,
        memoryAnswerFailures: 0
      },
      memoryQuestions
    );
    const helper = summarizeHelperUsage(helperUsage);
    const memoryAnswer = worker(
      "mcp_memory_answer",
      memoryQuestions.calls,
      memoryQuestions.failures
    );
    return {
      modelWorkflows: available(identity, {
        memoryAnswer: {
          ...memoryAnswer,
          helperUsage,
          durationMs: helper.durationMs,
          tokens: helper.complete ? helper.tokens : memoryAnswer.tokens,
          costs: {
            ...memoryAnswer.costs,
            apiEquivalentUsd: helper.apiEquivalentUsd
          }
        },
        lcmSummary: worker("lcm_summary"),
        sessionTitle: worker("session_title")
      }),
      workerBytes:
        question?.worker_rss == null ? null : Number(question.worker_rss),
      memoryQuestions,
      memoryAnswerDiagnosticRows: diagnosticRows,
      subscriptionQuotaSignals: helperQuotaExhaustion
        ? [helperQuotaExhaustion]
        : []
    };
  } finally {
    await pool.end();
  }
};

export const createRecordedReplayTelemetryCollector = (
  options: RecordedReplayTelemetryOptions
): Collector => {
  return async ({ identity, captured }) => {
    const observation = observations.get(key(identity));
    if (!observation) {
      if (conditionUsesKoed(identity.condition))
        throw new Error("Mandatory recorded attempt observation is absent");
    } else if (key(observation.identity) !== key(identity)) {
      throw new Error("Recorded attempt observation identity does not match");
    }
    const active = observation ?? { identity };
    if (
      conditionUsesKoed(identity.condition) &&
      (!active.bridge || !active.embeddings)
    )
      throw new Error("Recorded Koed attempt lacks mandatory live observers");
    const bridge = active.bridge?.() ?? {
      mcpCalls: 0,
      mcpFailures: 0,
      memoryAnswerCalls: 0,
      memoryAnswerFailures: 0,
      searches: 0,
      expansions: 0,
      stages: 0,
      evidenceCount: 0,
      workerPeakRssBytes: null,
      memoryAnswerRequests: []
    };
    const database = await databaseObservers(identity, active, options);
    const interactions = reconcileMemoryAnswerInteractionCounts(
      bridge,
      database.memoryQuestions
    );
    const memoryAnswerDiagnostics = collectMemoryAnswerDiagnostics(
      database.memoryAnswerDiagnosticRows,
      database.memoryQuestions.calls,
      bridge.memoryAnswerCalls
    );
    const embedding = active.embeddings?.() ?? {
      calls: 0,
      tokens: 0,
      durationMs: 0
    };
    const native = captured.trial.nativeUsage;
    const nativeTokens = native ? nativeUsageTotals(native) : null;
    const pricing = native ? priceNativeUsage(native) : null;
    return {
      subscriptionQuotaSignals: database.subscriptionQuotaSignals ?? [],
      codex: available(identity, {
        ...(native ? { codingUsage: native } : {}),
        tokens: {
          uncachedInput: nativeTokens?.uncachedInput ?? null,
          cachedInput: nativeTokens
            ? nativeTokens.cachedInput
            : captured.trial.usage.cachedInputTokens,
          output: nativeTokens
            ? nativeTokens.output
            : captured.trial.usage.outputTokens,
          reasoning: nativeTokens?.reasoning ?? null
        },
        costs: {
          providerBilledUsd: null,
          apiEquivalentUsd: pricing?.apiEquivalentUsd ?? null,
          subscriptionUsd: null
        },
        turns: captured.trial.interactions.turns,
        toolCalls: captured.trial.interactions.toolCalls,
        toolFailures: null,
        mcpCalls: interactions.mcpCalls,
        mcpFailures: interactions.mcpFailures,
        memoryAnswerCalls: interactions.memoryAnswerCalls,
        memoryAnswerFailures: interactions.memoryAnswerFailures
      }),
      koedRecall: available(identity, {
        searches: bridge.searches,
        expansions: bridge.expansions,
        stages: bridge.stages,
        evidenceCount: bridge.evidenceCount,
        projectionMs: null,
        lcmMs: null,
        queueMs: null,
        memoryAnswerRequests: bridge.memoryAnswerRequests,
        ...(bridge.uncollectedMemoryAnswers === undefined
          ? {}
          : { uncollectedMemoryAnswers: bridge.uncollectedMemoryAnswers }),
        memoryAnswerDiagnostics
      }),
      modelWorkflows: database.modelWorkflows,
      embeddings: available(identity, embedding),
      processRss: available(identity, {
        apiBytes: await rss(active.apiPid),
        runtimeBytes: await rss(active.runtimePid),
        workerBytes: bridge.workerPeakRssBytes ?? database.workerBytes
      })
    } as Observers;
  };
};
