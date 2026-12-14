import {
  conversationSummaryInstructions,
  conversationSummaryModelFlow,
  conversationSummaryPrompt,
  floatingKinEvidenceBudgetBytes,
  floatingKinEvidenceLimit,
  floatingKinSummarySchema,
  projectSummaryAnchorSourceIdSchema,
  projectSummaryInstructions,
  projectSummaryPrompt,
  type ConversationSummaryState,
  type FloatingKinEvidence,
  type FloatingKinSummary,
  type FloatingKinSummaryRequest,
  type PageSummaryBatchResult,
  type PageSummaryRequest
} from "@koed-labs/shared";
import { z } from "zod";
import type { BlockingAnswerAdmission } from "./answer-admission.js";
import { resolveLocalMemoryAgentConfig } from "./ai-client-assignment.js";
import {
  localAiClientLaunchBinding,
  localConfigIdentityDiagnosticCode
} from "./ai-client-capability-publisher.js";
import { resolveConfiguredLocalAiClientInstance } from "./ai-client-instance-registry.js";
import {
  ClaudeSummaryClientError,
  runAiClientJsonTask,
  type AiClientProvider,
  type AiClientRunConfig
} from "./ai-client-runner.js";
import { CodexSummaryClientError } from "./codex-summary-runner.js";
import {
  fingerprintFloatingKinEvidence,
  matchesFloatingKinEvidence,
  type FloatingKinHistory
} from "./floating-kin-history.js";
import {
  MemoryApiError,
  type LocalMemoryAgentSettingRecord,
  type MemoryApiClient
} from "./index.js";
import { logger } from "./logger.js";
import {
  projectSummaryContextFingerprint,
  readProjectSummaryContext,
  type ProjectSummaryContext
} from "./project-summary-context.js";

const summaryDeadlineMs = 30_000;
const generatedSummary = z.strictObject({
  captured: z.string().trim().min(1).max(8192),
  inferred: z.string().trim().min(1).max(8192).nullable(),
  sourceIds: z.array(z.string().uuid()).min(1).max(64)
});
const generatedProjectSummary = generatedSummary.extend({
  captured: z.string().trim().max(8192),
  sourceIds: z.array(z.uuid()).max(64),
  overview: z
    .strictObject({
      text: z.string().trim().min(1).max(360),
      sourceIds: z
        .array(z.union([z.uuid(), projectSummaryAnchorSourceIdSchema]))
        .min(1)
        .max(64)
    })
    .nullable()
});
const olderProjectEvidenceLimit = 8;
const olderProjectBudgetBytes = 16_000;

type SummaryRequest = FloatingKinSummaryRequest | PageSummaryRequest;
type SummaryInputs = {
  recent: FloatingKinEvidence;
  evidence: FloatingKinEvidence;
  project?: { older: FloatingKinEvidence; context: ProjectSummaryContext };
};

function inspectProjectContext({ recent, project }: SummaryInputs) {
  if (!project) return undefined;
  const { sources } = project.context;
  const hasOverviewEvidence = sources.some(({ kind }) => kind === "readme");
  return {
    fingerprint: projectSummaryContextFingerprint(project.context),
    eligibleSourceCount:
      recent.items.length || hasOverviewEvidence ? sources.length : 0
  };
}

function admitEvidence(
  evidence: FloatingKinEvidence,
  request: SummaryRequest,
  {
    oldest = false,
    limit = floatingKinEvidenceLimit,
    budget = floatingKinEvidenceBudgetBytes
  } = {}
) {
  const items = [...evidence.items].sort(
    (a, b) =>
      (oldest ? 1 : -1) *
        (Date.parse(a.occurredAt) - Date.parse(b.occurredAt)) ||
      a.id.localeCompare(b.id)
  );
  const ids = new Set<string>();
  for (const item of items) {
    if (
      ids.has(item.id) ||
      (request.action === "conversation"
        ? item.sessionId !== request.sessionId
        : item.kind !== "memory_event")
    ) {
      throw new Error("Invalid Floating Kin evidence scope");
    }
    ids.add(item.id);
  }
  let bytes = 0;
  const admitted = [];
  for (const item of items) {
    if (admitted.length === limit) break;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > budget) {
      if (items.some(({ kind }) => kind === "conversation_item"))
        throw new Error("Floating Kin raw evidence exceeds its atomic budget");
      break;
    }
    admitted.push(item);
  }
  return {
    items: admitted,
    truncated: evidence.truncated || admitted.length < items.length
  };
}

async function readSummaryInputs(
  client: MemoryApiClient,
  environment: NodeJS.ProcessEnv,
  authorization: string,
  request: SummaryRequest,
  signal: AbortSignal
): Promise<SummaryInputs> {
  const latest = client.readFloatingKinEvidence(request, authorization, signal);
  if ("sessionId" in request) {
    const recent = admitEvidence(await latest, request);
    return { recent, evidence: recent };
  }

  const [newest, oldest, context] = await Promise.all([
    latest,
    client.readFloatingKinEvidence(
      { ...request, order: "oldest" },
      authorization,
      signal
    ),
    readProjectSummaryContext(
      client,
      environment,
      authorization,
      request.projectId,
      signal
    )
  ]);
  const recent = admitEvidence(newest, request, {
    limit: floatingKinEvidenceLimit - olderProjectEvidenceLimit,
    budget: floatingKinEvidenceBudgetBytes - olderProjectBudgetBytes
  });
  const recentIds = new Set(recent.items.map(({ id }) => id));
  const older = admitEvidence(
    { ...oldest, items: oldest.items.filter(({ id }) => !recentIds.has(id)) },
    request,
    {
      oldest: true,
      limit: olderProjectEvidenceLimit,
      budget: olderProjectBudgetBytes
    }
  );
  return {
    recent,
    project: { older, context },
    evidence: {
      items: [...recent.items, ...older.items],
      truncated: recent.truncated || older.truncated
    }
  };
}

const localConfigIdentityDiagnostic = z.object({
  code: z.literal(localConfigIdentityDiagnosticCode),
  details: z.object({ localConfigIdentityHash: z.string() })
});

function summaryPrompt(
  action: FloatingKinSummaryRequest["action"],
  { recent, project }: SummaryInputs,
  page: boolean
) {
  if (project) {
    const { name, sources } = project.context;
    return `${projectSummaryPrompt}\nProject name and local Anchor context (JSON data):\n${JSON.stringify({ name, sources })}\nRecent Project Memory (JSON data):\n${JSON.stringify(recent.items)}\nOlder Project Memory for the overview (JSON data):\n${JSON.stringify(project.older.items)}`;
  }
  const question = page
    ? conversationSummaryPrompt
    : action === "conversation"
      ? "Summarize this Conversation in at most 5 bullets total. Prioritize current task, status, blockers, and next action."
      : "Briefly summarize the wider Project in at most 3 high-value bullets total. Prioritize current status, blockers, and next action relevant to this Conversation.";
  return `${question}\nCaptured evidence (JSON data):\n${JSON.stringify(recent.items)}`;
}

type ListSettings = () => ReturnType<
  MemoryApiClient["listLocalMemoryAgentSettings"]
>;

function memoryModelIdentity({
  provider,
  aiClientInstanceId,
  model,
  reasoningEffort
}: Pick<
  LocalMemoryAgentSettingRecord,
  "provider" | "aiClientInstanceId" | "model" | "reasoningEffort"
>) {
  return JSON.stringify([provider, aiClientInstanceId, model, reasoningEffort]);
}

async function configuredMemoryModelIdentity(listSettings: ListSettings) {
  const { settings } = await listSettings();
  const assignment = settings.find(
    ({ flowKey }) => flowKey === conversationSummaryModelFlow
  );
  return assignment ? memoryModelIdentity(assignment) : null;
}

async function resolveAssignment(
  client: MemoryApiClient,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  listSettings: ListSettings
) {
  return resolveLocalMemoryAgentConfig({
    client: {
      listLocalMemoryAgentSettings: listSettings,
      listAiClientInstances: () => client.listAiClientInstances(signal)
    },
    flowKey: conversationSummaryModelFlow,
    verifyNativeCodexAuth: true,
    fallback: () => null,
    fromSetting: (setting, snapshot) => {
      const {
        provider,
        aiClientInstanceId,
        model,
        reasoningEffort,
        timeoutMs
      } = setting;
      if (
        provider !== "codex" &&
        provider !== "claude" &&
        provider !== "pi" &&
        provider !== "antigravity"
      )
        return null;
      const instance = resolveConfiguredLocalAiClientInstance({
        instanceId: aiClientInstanceId,
        driverId: provider,
        env: environment
      });
      const diagnostics = snapshot.capabilities.diagnostics;
      if (!Array.isArray(diagnostics)) return null;
      const binding = localAiClientLaunchBinding(instance, environment);
      if (
        !diagnostics.some((diagnostic) => {
          const identity = localConfigIdentityDiagnostic.safeParse(diagnostic);
          return (
            identity.success &&
            identity.data.details.localConfigIdentityHash ===
              binding.localConfigIdentityHash
          );
        })
      )
        return null;
      return {
        provider,
        aiClientInstanceId,
        model,
        reasoningEffort,
        timeoutMs: Math.min(summaryDeadlineMs, Math.max(1000, timeoutMs)),
        cwd: process.cwd(),
        executablePath: binding.executablePath,
        env: binding.env
      } satisfies Pick<
        AiClientRunConfig,
        | "provider"
        | "aiClientInstanceId"
        | "model"
        | "reasoningEffort"
        | "cwd"
        | "executablePath"
        | "env"
      > & { timeoutMs: number };
    }
  });
}

async function synthesize(
  request: SummaryRequest,
  inputs: SummaryInputs,
  config: NonNullable<Awaited<ReturnType<typeof resolveAssignment>>>,
  signal: AbortSignal,
  page: boolean
): Promise<FloatingKinSummary> {
  signal.throwIfAborted();
  const { recent, evidence, project } = inputs;
  const instructions = project
    ? projectSummaryInstructions
    : conversationSummaryInstructions;
  const result = await runAiClientJsonTask(
    summaryPrompt(request.action, inputs, page),
    {
      ...config,
      clientName: "koed-floating-kin",
      systemPrompt: instructions,
      developerInstructions: instructions,
      outputSchema: z.toJSONSchema(
        project ? generatedProjectSummary : generatedSummary
      ),
      isolatedSummary: true,
      signal
    },
    config.timeoutMs
  );
  signal.throwIfAborted();
  if (result.text.length > 128_000) return { status: "unavailable" };
  const value: unknown = JSON.parse(result.text);
  const generatedProject = project
    ? generatedProjectSummary.parse(value)
    : null;
  const generated = generatedProject ?? generatedSummary.parse(value);
  const maxSummaryChars = request.action === "project" ? 900 : 1400;
  if (
    generated.captured.length + (generated.inferred?.length ?? 0) >
    maxSummaryChars
  )
    return { status: "unavailable" };
  const resolveSources = (
    ids: string[],
    items: FloatingKinEvidence["items"]
  ) => {
    const admitted = new Map(items.map((item) => [item.id, item]));
    return [...new Set(ids)].map((id) => {
      const item = admitted.get(id);
      if (!item) throw new Error("Floating Kin cited unadmitted evidence");
      const { text: _, ...source } = item;
      return source;
    });
  };
  const sources = resolveSources(generated.sourceIds, recent.items);
  let overview;
  if (project && generatedProject?.overview) {
    const overviewIds = [...new Set(generatedProject.overview.sourceIds)];
    const anchors = overviewIds
      .filter((id) => id.startsWith("anchor-"))
      .map((id) => {
        const anchor = project.context.sources.find(
          (source) => source.id === id
        );
        if (!anchor)
          throw new Error("Project summary cited unadmitted Anchor context");
        return anchor;
      });
    const overviewSources = resolveSources(
      overviewIds.filter((id) => !id.startsWith("anchor-")),
      evidence.items
    );
    if (
      !overviewSources.length &&
      !anchors.some(({ kind }) => kind === "readme")
    )
      return { status: "unavailable" };
    overview = {
      text: generatedProject.overview.text,
      sources: overviewSources,
      ...(anchors.length > 0 && {
        anchorSources: anchors.map(({ id, label }) => ({ id, label }))
      })
    };
  }
  const emptyProject =
    page &&
    !("sessionId" in request) &&
    generatedProject?.overview === null &&
    !generated.captured &&
    generated.inferred === null &&
    !sources.length;
  const datedEvidence = page ? recent.items : sources;
  return floatingKinSummarySchema.parse({
    status: "answered",
    ...(emptyProject && { empty: true }),
    captured: generated.captured,
    inferred: generated.inferred,
    sources,
    ...(overview && { overview }),
    asOf: datedEvidence.reduce(
      (newest, source) =>
        Date.parse(source.occurredAt) > Date.parse(newest)
          ? source.occurredAt
          : newest,
      datedEvidence[0]?.occurredAt ?? new Date().toISOString()
    ),
    truncated: evidence.truncated,
    client:
      config.provider === "claude"
        ? "claude-code"
        : config.provider === "antigravity"
          ? "antigravity-cli"
          : config.provider,
    model: result.model,
    effort: config.reasoningEffort || null
  });
}

export async function summarizeFloatingKin(
  client: MemoryApiClient,
  admission: BlockingAnswerAdmission,
  environment: NodeJS.ProcessEnv,
  request: SummaryRequest,
  runtimeAuthorization: string,
  callerSignal: AbortSignal,
  history: FloatingKinHistory,
  { page = false } = {}
): Promise<FloatingKinSummary> {
  const deadline = AbortSignal.timeout(summaryDeadlineMs);
  let signal = AbortSignal.any([callerSignal, deadline]);
  let settings: ReturnType<ListSettings> | undefined;
  const listSettings = () =>
    (settings ??= client.listLocalMemoryAgentSettings(signal));
  const readEvidence = (evidenceIds?: string[]) =>
    client.readFloatingKinEvidence(
      evidenceIds ? { ...request, evidenceIds } : request,
      runtimeAuthorization,
      signal
    );
  const readOwner = () =>
    client
      .readFloatingKinHistoryOwner(
        runtimeAuthorization,
        AbortSignal.any([signal, AbortSignal.timeout(5_000)])
      )
      .catch(() => null);
  let release: (() => void) | undefined;
  let ticket: ReturnType<FloatingKinHistory["begin"]> | undefined;
  let stage: "admission" | "evidence" | "assignment" | "summary" = "admission";
  let provider: AiClientProvider | undefined;
  try {
    release = await admission.acquire(signal);
    ticket = history.begin(request);
    stage = "evidence";
    const owner = await readOwner();
    signal.throwIfAborted();
    if (page && !owner) return { status: "unavailable" };
    const inputs = await readSummaryInputs(
      client,
      environment,
      runtimeAuthorization,
      request,
      signal
    );
    const projectContext = inspectProjectContext(inputs);
    signal.throwIfAborted();
    if (!inputs.recent.items.length && !projectContext?.eligibleSourceCount)
      return { status: "no_evidence" };
    if (page && owner) {
      const pageRequest: PageSummaryRequest = request;
      const cached = await history.inspectPage(
        owner,
        pageRequest,
        inputs.evidence,
        signal,
        projectContext
      );
      if (cached.summary && !cached.hasNewEvidence) {
        stage = "assignment";
        const currentAssignment =
          await configuredMemoryModelIdentity(listSettings);
        signal.throwIfAborted();
        if (
          !currentAssignment ||
          currentAssignment === cached.assignmentIdentity
        ) {
          return (await readOwner()) === owner
            ? cached.summary
            : { status: "unavailable" };
        }
      }
    }
    stage = "assignment";
    const config = await resolveAssignment(
      client,
      environment,
      signal,
      listSettings
    );
    signal.throwIfAborted();
    if (!config) return { status: "client_unavailable" };
    // Check all proposed inputs, including uncited context, before disclosure
    // to the AI Client and again before returning or saving the answer.
    stage = "evidence";
    const fingerprints = fingerprintFloatingKinEvidence(inputs.evidence);
    const inputsStillEligible = async () => {
      const [refreshed, refreshedProject] = await Promise.all([
        fingerprints.size
          ? readEvidence([...fingerprints.keys()])
          : inputs.evidence,
        "sessionId" in request
          ? undefined
          : readProjectSummaryContext(
              client,
              environment,
              runtimeAuthorization,
              request.projectId,
              signal
            )
      ]);
      signal.throwIfAborted();
      return (
        matchesFloatingKinEvidence(fingerprints, refreshed) &&
        (!refreshedProject ||
          projectSummaryContextFingerprint(refreshedProject) ===
            projectContext?.fingerprint) &&
        (!page || (await readOwner()) === owner)
      );
    };
    if (!(await inputsStillEligible())) return { status: "unavailable" };
    signal.throwIfAborted();
    stage = "summary";
    provider = config.provider;
    signal = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.min(config.timeoutMs, summaryDeadlineMs))
    ]);
    const result = await synthesize(request, inputs, config, signal, page);
    signal.throwIfAborted();
    if (result.status !== "answered") return result;

    const sameOwner = owner !== null && (await readOwner()) === owner;
    signal.throwIfAborted();
    if (page && !sameOwner) return { status: "unavailable" };
    if (!(await inputsStillEligible())) return { status: "unavailable" };
    if (sameOwner)
      ticket.remember(
        owner,
        result,
        fingerprints,
        signal,
        page
          ? {
              assignmentIdentity: memoryModelIdentity(config),
              contextFingerprint: projectContext?.fingerprint
            }
          : undefined
      );
    return result;
  } catch (error) {
    if (callerSignal.aborted) return { status: "cancelled" };
    if (signal.aborted) return { status: "timed_out" };
    if (
      (!release &&
        (error as { statusCode?: number } | null)?.statusCode === 429) ||
      (error instanceof MemoryApiError && error.status === 429)
    )
      return { status: "busy" };
    const clientError =
      error instanceof ClaudeSummaryClientError ||
      error instanceof CodexSummaryClientError;
    // Provider errors can contain prompts, paths, or credentials. Log only known reasons.
    logger.warn(
      {
        stage,
        provider,
        reason: clientError ? error.reason : "unexpected_error"
      },
      "Floating Kin summary failed"
    );
    return {
      status:
        clientError || stage === "assignment"
          ? "client_unavailable"
          : "unavailable"
    };
  } finally {
    ticket?.finish();
    release?.();
  }
}

export async function readPageSummary(
  client: MemoryApiClient,
  environment: NodeJS.ProcessEnv,
  request: PageSummaryRequest,
  runtimeAuthorization: string,
  callerSignal: AbortSignal,
  history: FloatingKinHistory
): Promise<ConversationSummaryState | null> {
  const result = await readPageSummaries(
    client,
    environment,
    [request],
    runtimeAuthorization,
    callerSignal,
    () => history
  );
  return result.status === "ready" ? (result.states[0] ?? null) : null;
}

const isThrottled = (error: unknown): error is MemoryApiError =>
  error instanceof MemoryApiError && error.status === 429;

const throttleDelay = (error: MemoryApiError) =>
  Math.max(1_000, Math.min(120_000, error.retryAfterMs ?? 60_000));

export async function readPageSummaries(
  client: MemoryApiClient,
  environment: NodeJS.ProcessEnv,
  requests: readonly PageSummaryRequest[],
  runtimeAuthorization: string,
  callerSignal: AbortSignal,
  historyFor: (request: PageSummaryRequest) => FloatingKinHistory
): Promise<PageSummaryBatchResult> {
  const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(5_000)]);
  const readOwner = () =>
    client.readFloatingKinHistoryOwner(runtimeAuthorization, signal);
  try {
    const owner = await readOwner();
    if (!owner) return { status: "unavailable" };
    let retryAfterMs = 0;
    const noteThrottle = (error: unknown) => {
      if (isThrottled(error))
        retryAfterMs = Math.max(retryAfterMs, throttleDelay(error));
    };
    let model: Promise<string | null> | undefined;
    const readModel = () =>
      (model ??= configuredMemoryModelIdentity(() =>
        client.listLocalMemoryAgentSettings(signal)
      ).catch((error: unknown) => {
        noteThrottle(error);
        return null;
      }));
    const states = await Promise.all(
      requests.map(async (request) => {
        try {
          const inputs = await readSummaryInputs(
            client,
            environment,
            runtimeAuthorization,
            request,
            signal
          );
          const projectContext = inspectProjectContext(inputs);
          const { assignmentIdentity, ...state } = await historyFor(
            request
          ).inspectPage(
            owner,
            request,
            inputs.evidence,
            signal,
            projectContext
          );
          const current =
            assignmentIdentity &&
            (inputs.recent.items.length || projectContext?.eligibleSourceCount)
              ? await readModel()
              : null;
          return {
            ...state,
            hasModelChanged: current !== null && current !== assignmentIdentity
          };
        } catch (error) {
          noteThrottle(error);
          return null;
        }
      })
    );
    if ((await readOwner()) !== owner) return { status: "unavailable" };
    signal.throwIfAborted();
    return { status: "ready", states, ...(retryAfterMs && { retryAfterMs }) };
  } catch (error) {
    return isThrottled(error)
      ? { status: "busy", retryAfterMs: throttleDelay(error) }
      : { status: "unavailable" };
  }
}
