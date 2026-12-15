import { randomUUID } from "node:crypto";
import { resolveMcpConversationDirectory } from "./conversation-directory.js";
import {
  activeGrokBuildRegistration,
  grokBuildSignals
} from "./grok-build-signals.js";
import { resolveMcpConversationBinding } from "./conversation-binding.js";
import { formatMemoryAnswerCompletion } from "../integrations/pi/memory-answer-presentation.mjs";
import { splitMemoryAnswerDeliveryInput } from "../integrations/pi/memory-answer-delivery-policy.mjs";
import {
  memoryAnswerTaskInputSchema,
  memoryAnswerResultInputSchema,
  memoryAnswerResultToolDescription,
  memoryAnswerCancelToolDescription,
  pendingMemoryAnswerTask,
  collectMemoryAnswerTask,
  presentMemoryAnswerTask,
  validateMemoryAnswerTask
} from "./mcp-memory-answer-tasks.js";
export {
  memoryAnswerTaskInputSchema,
  memoryAnswerResultInputSchema,
  memoryAnswerResultToolDescription,
  memoryAnswerCancelToolDescription
} from "./mcp-memory-answer-tasks.js";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  type McpRequestContext,
  type RegisteredTool,
  type StandardSchemaWithJSON
} from "@modelcontextprotocol/server";
import releaseManifest from "@koed-labs/koed/package.json" with { type: "json" };
import { assertKoedReleaseVersion } from "@koed-labs/koed/release-version";
import {
  allTools,
  exposedTools,
  MEMORY_ANSWER_RETRIEVAL_META,
  memoryAnswerToolDescription,
  memoryIntakeProposeToolDescription,
  memoryServerInstructions,
  resolveToolExposureConfig,
  unavailableBackendToolCapabilities,
  type BackendToolCapabilities
} from "./index.js";
import {
  LocalAiRuntimeClient,
  LocalAiRuntimeError
} from "./local-runtime-client.js";
import type {
  LocalRuntimeCallerContext,
  LocalRuntimeToolName,
  LocalRuntimeCapabilities
} from "./local-runtime-protocol.js";
import {
  memoryAccessCheckInputSchema,
  memoryAnswerMcpSchema,
  parseMemoryAnswerRequest,
  memoryExpandInputSchema,
  memoryIntakeProposeInputSchema,
  memorySearchInputSchema,
  memoryWorkspacesInputSchema
} from "./memory-tool-schemas.js";

export const KOED_MCP_PROTOCOL_VERSION = "2026-07-28" as const;

export const resolveKoedMcpServerVersion = (manifest: unknown): string => {
  const version =
    manifest && typeof manifest === "object"
      ? (manifest as { version?: unknown }).version
      : undefined;
  return assertKoedReleaseVersion(version, "Koed release metadata");
};

export const KOED_MCP_SERVER_VERSION =
  resolveKoedMcpServerVersion(releaseManifest);

export const KOED_MCP_UNAVAILABLE_MESSAGE =
  "The koed MCP cannot connect to the local server.";

const jsonResponse = (payload: Record<string, unknown>) => ({
  structuredContent: payload,
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }]
});

const toolErrorResponse = (message: string) => ({
  isError: true,
  content: [{ type: "text" as const, text: message }]
});

type RuntimeToolCapabilities = BackendToolCapabilities &
  Pick<
    LocalRuntimeCapabilities,
    "supportedTools" | "memoryAnswerTeamBackendAvailable"
  >;

const supportsRuntimeTool = (
  capabilities: RuntimeToolCapabilities,
  name: LocalRuntimeToolName
): boolean =>
  capabilities.supportedTools
    ? capabilities.supportedTools.includes(name)
    : name !== "memory_workspaces";

const backendToolCapabilities = async (
  runtimeClient: KoedMcpRuntimeClient
): Promise<RuntimeToolCapabilities> =>
  runtimeClient.capabilities().then((capabilities) => ({
    supportedTools: capabilities.supportedTools,
    memoryAnswerTeamBackendAvailable:
      capabilities.memoryAnswerTeamBackendAvailable,
    curatedMemoryIntakeAvailable:
      capabilities.curatedMemoryIntakeAvailable === true
  }));

const defaultCallerContext = (
  context: Parameters<NonNullable<Parameters<McpServer["registerTool"]>[2]>>[1],
  cwd: string,
  legacyServer?: McpServer["server"]
): LocalRuntimeCallerContext => {
  const envelope = (context.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  // Legacy stdio clients declare identity once during initialize. Modern
  // requests must use their own envelope, never the previous request's identity.
  const info = asRecord(
    legacyServer
      ? legacyServer.getClientVersion()
      : envelope[CLIENT_INFO_META_KEY]
  );
  const protocolVersion = legacyServer
    ? legacyServer.getNegotiatedProtocolVersion()
    : envelope[PROTOCOL_VERSION_META_KEY];
  const clientCapabilities = asRecord(
    legacyServer
      ? legacyServer.getClientCapabilities()
      : envelope[CLIENT_CAPABILITIES_META_KEY]
  );
  const clientInfo = Object.fromEntries(
    ["name", "version", "title"].flatMap((key) => {
      const value = info?.[key];
      return typeof value === "string" && value.length <= 160
        ? [[key, value]]
        : [];
    })
  );
  return {
    cwd,
    ...(typeof protocolVersion === "string" ? { protocolVersion } : {}),
    ...(Object.keys(clientInfo).length ? { clientInfo } : {}),
    ...(clientCapabilities ? { clientCapabilities } : {})
  };
};

const toolDescription = (name: LocalRuntimeToolName): string => {
  switch (name) {
    case "memory_answer":
      return memoryAnswerToolDescription;
    case "memory_workspaces":
      return "Use the existing Koed enrollment to discover authorized Team Workspaces before Team recall when Workspace or backend IDs are unknown. Returns IDs and names, never credentials. Pass the selected Workspace's team_workspace_id and team_backend_id to memory_answer. The Workspace open in Desktop does not select MCP scope. An unavailable backend is not evidence that its Team Memory is empty.";
    case "memory_intake_propose":
      return memoryIntakeProposeToolDescription;
    case "memory_access_check":
      return "Diagnose the local Koed memory integration. Normal recall should use memory_answer.";
    case "memory_search":
      return "Diagnostic low-level memory search. Normal recall should use memory_answer.";
    case "memory_expand":
      return "Diagnostic low-level memory-node expansion. Normal recall should use memory_answer.";
  }
};

const toolTitle = (name: LocalRuntimeToolName): string => {
  switch (name) {
    case "memory_answer":
      return "Answer from memory";
    case "memory_workspaces":
      return "Discover Team Workspaces";
    case "memory_intake_propose":
      return "Propose Curated Memory";
    case "memory_access_check":
      return "Memory access check";
    case "memory_search":
      return "Search memory";
    case "memory_expand":
      return "Expand memory node";
  }
};

const toolSchema = (
  name: LocalRuntimeToolName,
  advertiseTeamRecall: boolean,
  grok?: Parameters<typeof memoryAnswerMcpSchema>[1]
): StandardSchemaWithJSON => {
  switch (name) {
    case "memory_answer":
      return memoryAnswerMcpSchema(advertiseTeamRecall, grok);
    case "memory_workspaces":
      return memoryWorkspacesInputSchema;
    case "memory_intake_propose":
      return memoryIntakeProposeInputSchema;
    case "memory_access_check":
      return memoryAccessCheckInputSchema;
    case "memory_search":
      return memorySearchInputSchema;
    case "memory_expand":
      return memoryExpandInputSchema;
  }
};

export type KoedMcpRuntimeClient = Pick<
  LocalAiRuntimeClient,
  | "capabilities"
  | "callTool"
  | "startMemoryAnswerTask"
  | "getMemoryAnswerTask"
  | "cancelMemoryAnswerTask"
> & {
  /** Bounds `memory_answer_result(wait=true)` observation for this runtime. */
  readonly memoryAnswerObservation?: {
    maxObservationMs?: number;
    pollMs?: number;
  };
};

// Static collection outcomes that are safe to show and must not read as denial.
const passThroughCollectionErrors = new Set([
  "Memory Answer task has expired.",
  "Memory Answer observation lifecycle ended. Collect the existing task again if needed."
]);

// The runtime rejected the request before accepting a task, so the caller may
// safely correct or retry it. Timeouts and 5xx responses stay ambiguous.
const isDefinitiveSubmissionRejection = (error: unknown): boolean =>
  error instanceof LocalAiRuntimeError &&
  error.statusCode >= 400 &&
  error.statusCode < 500 &&
  error.statusCode !== 408;

export interface CreateKoedMcpServerOptions {
  runtimeClient?: KoedMcpRuntimeClient;
  environment?: NodeJS.ProcessEnv;
  callerContextResolver?: McpCallerContextResolver;
  /**
   * Longest wait for Local AI Runtime capabilities before the server is
   * returned to answer the opening request. Omit it to wait for the whole
   * capability request: a stateless server must know its tools within that
   * one request. A server pinned to one connection (stdio) can pass a bound.
   * When the bound passes, discovery continues in the background, and the
   * client receives `notifications/tools/list_changed` when the
   * capability-gated tools register. A busy runtime then cannot push the
   * client's connect handshake past its timeout.
   */
  capabilityWaitMs?: number;
}

type CapabilityDiscovery =
  | { ok: true; capabilities: RuntimeToolCapabilities }
  | { ok: false };

const settledWithin = <T>(
  promise: Promise<T>,
  waitMs: number | undefined
): Promise<T | undefined> => {
  if (waitMs === undefined) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, waitMs));
    timer.unref?.();
  });
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer));
};

export interface McpCallerContextResolverInput {
  defaultContext: LocalRuntimeCallerContext;
  requestContext: McpRequestContext;
}

export type McpCallerContextResolver = (
  input: McpCallerContextResolverInput
) => LocalRuntimeCallerContext;

export const createKoedMcpServer = async (
  _requestContext: McpRequestContext,
  {
    runtimeClient = new LocalAiRuntimeClient(),
    environment = process.env,
    callerContextResolver,
    capabilityWaitMs
  }: CreateKoedMcpServerOptions = {}
): Promise<McpServer> => {
  const installation = environment.KOED_GROK;
  if (
    installation !== undefined &&
    installation !== "cli" &&
    installation !== "desktop"
  )
    throw new Error("Unknown Grok Build installation");
  const grok: Parameters<typeof memoryAnswerMcpSchema>[1] = installation
    ? {
        installation,
        consume(input) {
          const home = environment.KOED_HOME;
          if (!home || callerContextResolver) return null;
          try {
            const registration = activeGrokBuildRegistration(
              home,
              installation
            );
            return registration
              ? grokBuildSignals(home, registration).consume(input)
              : null;
          } catch {
            return null;
          }
        }
      }
    : undefined;
  const invocationNamespace = randomUUID();
  let runtimeCapabilities: RuntimeToolCapabilities =
    unavailableBackendToolCapabilities;
  let runtimeAvailable = true;
  // A completed tool call proves the runtime is reachable. A late failure of
  // the opening discovery must not mark the runtime unavailable after that.
  let runtimeConfirmed = false;
  let capabilitiesNeedRefresh = true;
  let discoveryInFlight = true;
  const capabilityDiscovery: Promise<CapabilityDiscovery> =
    backendToolCapabilities(runtimeClient).then(
      (capabilities) => ({ ok: true, capabilities }),
      () => ({ ok: false })
    );
  const toolExposure = resolveToolExposureConfig(environment);
  const registeredTools = new Map<LocalRuntimeToolName, RegisteredTool>();
  let advertisedTeamRecall = false;
  const server = new McpServer(
    {
      name: "koed-mcp",
      title: "Koed Memory",
      version: KOED_MCP_SERVER_VERSION
    },
    {
      instructions: memoryServerInstructions,
      supportedProtocolVersions:
        _requestContext.era === "legacy" && _requestContext.requestInfo
          ? [KOED_MCP_PROTOCOL_VERSION, "2025-11-25"]
          : [KOED_MCP_PROTOCOL_VERSION],
      cacheHints: {
        "server/discover": { ttlMs: 30_000, cacheScope: "private" },
        "tools/list": { ttlMs: 30_000, cacheScope: "private" }
      }
    }
  );

  const markRuntimeAvailable = async (): Promise<void> => {
    runtimeAvailable = true;
    runtimeConfirmed = true;
    // The opening discovery registers its tools itself when it settles.
    if (!capabilitiesNeedRefresh || discoveryInFlight) return;
    try {
      runtimeCapabilities = await backendToolCapabilities(runtimeClient);
      syncExposedTools(runtimeCapabilities);
      capabilitiesNeedRefresh = false;
    } catch {
      // A successful tool call can still return while capability refresh
      // waits for the Local AI Runtime to finish starting.
    }
  };

  const registerTool = (toolName: LocalRuntimeToolName): void => {
    if (registeredTools.has(toolName)) return;
    const tool = server.registerTool(
      toolName,
      {
        title: toolTitle(toolName),
        description:
          grok && toolName === "memory_answer"
            ? "Ask Koed about the Personal Projects containing this Conversation. Use response_detail=with_citations to see sources."
            : toolDescription(toolName),
        ...(toolName === "memory_answer"
          ? { annotations: { readOnlyHint: true, destructiveHint: false } }
          : {}),
        inputSchema: toolSchema(toolName, advertisedTeamRecall, grok)
      },
      async (input, context) => {
        try {
          // This is per-invocation transport context, never durable tool input.
          // A shared adapter must not retain the last Conversation's directory.
          const {
            conversation_cwd,
            conversation_id,
            conversation_source,
            ...executionInput
          } = input as Record<string, unknown>;
          const fallback = defaultCallerContext(
            context,
            process.cwd(),
            _requestContext.era === "legacy" ? server.server : undefined
          );
          const directory = callerContextResolver
            ? fallback.cwd
            : resolveMcpConversationDirectory({
                conversationCwd: conversation_cwd,
                managedCwd: environment.KOED_MCP_CWD,
                metadata: context.mcpReq._meta,
                clientName: fallback.clientInfo?.name,
                startupCwd: fallback.cwd
              });
          const resolvedCaller = callerContextResolver
            ? callerContextResolver({
                defaultContext: fallback,
                requestContext: _requestContext
              })
            : { ...fallback, cwd: directory ?? fallback.cwd };
          const conversation = resolveMcpConversationBinding({
            conversationId: conversation_id,
            conversationSource: conversation_source,
            metadata: context.mcpReq._meta,
            clientName: fallback.clientInfo?.name,
            trustedConversation: resolvedCaller.conversation
          });
          const caller = { ...resolvedCaller, conversation };
          if (
            toolName === "memory_answer" &&
            executionInput.search_domain === "global" &&
            directory === undefined &&
            !callerContextResolver &&
            executionInput.project_id === undefined &&
            executionInput.recall_target === undefined &&
            executionInput.repository_context === undefined
          ) {
            // Unknown invocation context must not inherit the adapter's checkout.
            executionInput.repository_context = null;
          }
          // Runtime processes can outlive adapter upgrades or be replaced while
          // this MCP connection remains open. Recheck new contract features.
          const explicitTeamBackend =
            toolName === "memory_answer" &&
            executionInput.team_backend_id !== undefined;
          if (
            toolName === "memory_workspaces" ||
            (toolName === "memory_answer" &&
              executionInput.team_workspace_id !== undefined)
          ) {
            runtimeCapabilities = await backendToolCapabilities(runtimeClient);
            syncExposedTools(runtimeCapabilities);
            if (
              runtimeCapabilities.memoryAnswerTeamBackendAvailable === false &&
              (toolName === "memory_answer" ||
                !supportsRuntimeTool(runtimeCapabilities, toolName))
            ) {
              return toolErrorResponse(
                "Team recall is unavailable in the running Koed Local AI Runtime."
              );
            }
            if (
              !supportsRuntimeTool(runtimeCapabilities, toolName) ||
              (explicitTeamBackend &&
                !runtimeCapabilities.memoryAnswerTeamBackendAvailable)
            ) {
              return toolErrorResponse(
                "The running Koed Local AI Runtime does not support this Team recall feature. Restart the runtime through koed-server or Koed Desktop and reconnect MCP."
              );
            }
          }
          const invocationKey = `${context.sessionId ?? invocationNamespace}:${String(context.mcpReq.id)}`;
          const answerInput = executionInput;
          const delivery = splitMemoryAnswerDeliveryInput(answerInput);
          if (
            toolName === "memory_answer" &&
            delivery.requestedMode === "non_blocking"
          ) {
            try {
              const task = await runtimeClient.startMemoryAnswerTask(
                parseMemoryAnswerRequest(delivery.executionInput),
                caller,
                invocationKey,
                context.mcpReq.signal
              );
              validateMemoryAnswerTask(task);
              await markRuntimeAvailable();
              return jsonResponse({ ...pendingMemoryAnswerTask(task) });
            } catch (error) {
              if (isDefinitiveSubmissionRejection(error)) throw error;
              return toolErrorResponse(
                "Memory Answer acceptance could not be confirmed; a task may already exist. Do not automatically resubmit. Check Koed availability and authorization."
              );
            }
          }
          const response = await runtimeClient.callTool(
            toolName,
            toolName === "memory_answer"
              ? parseMemoryAnswerRequest(delivery.executionInput)
              : executionInput,
            caller,
            context.mcpReq.signal,
            invocationKey
          );
          await markRuntimeAvailable();
          if (toolName === "memory_answer" && response.status !== "pending") {
            const answerInput = input as Record<string, unknown>;
            const detailed =
              answerInput.include_evidence === true ||
              answerInput.response_detail === "with_citations" ||
              answerInput.response_detail === "with_evidence";
            const retrieval = response.retrieval;
            return {
              content: [
                {
                  type: "text" as const,
                  text: formatMemoryAnswerCompletion(response, "completed", {
                    includeDetails: detailed
                  })
                }
              ],
              ...(detailed ? { structuredContent: response } : {}),
              // Clients do not show _meta to the model. Observers such as the
              // benchmark bridge still need retrieval counts for compact recall.
              ...(retrieval && typeof retrieval === "object"
                ? { _meta: { [MEMORY_ANSWER_RETRIEVAL_META]: retrieval } }
                : {})
            };
          }
          return jsonResponse(response);
        } catch (error) {
          if (
            error instanceof LocalAiRuntimeError &&
            error.statusCode === 429
          ) {
            return {
              isError: true,
              ...jsonResponse({
                error: error.message,
                statusCode: 429,
                ...(error.retryAfterMs !== undefined
                  ? { retryAfterMs: error.retryAfterMs }
                  : {}),
                ...(error.rateLimitSource
                  ? { rateLimitSource: error.rateLimitSource }
                  : {})
              })
            };
          }
          if (!runtimeAvailable) {
            return toolErrorResponse(KOED_MCP_UNAVAILABLE_MESSAGE);
          }
          throw error;
        }
      }
    );
    registeredTools.set(toolName, tool);
  };

  let taskToolsRegistered = false;
  const registerMemoryAnswerTaskTools = (): void => {
    if (taskToolsRegistered) return;
    for (const name of [
      "memory_answer_result",
      "memory_answer_cancel"
    ] as const) {
      server.registerTool(
        name,
        {
          title:
            name === "memory_answer_result"
              ? "Collect Memory Answer"
              : "Cancel Memory Answer",
          description:
            name === "memory_answer_result"
              ? memoryAnswerResultToolDescription
              : memoryAnswerCancelToolDescription,
          annotations: {
            readOnlyHint: name === "memory_answer_result",
            destructiveHint: name === "memory_answer_cancel"
          },
          inputSchema:
            name === "memory_answer_result"
              ? memoryAnswerResultInputSchema
              : memoryAnswerTaskInputSchema
        },
        async (input, context) => {
          try {
            const collection =
              name === "memory_answer_result"
                ? memoryAnswerResultInputSchema.parse(input)
                : memoryAnswerTaskInputSchema.parse(input);
            const taskId = collection.task_id;
            // The runtime authenticates this fresh read, including current Team
            // membership. No connection-local cache authorizes disclosure.
            let task =
              name === "memory_answer_result"
                ? await collectMemoryAnswerTask(
                    {
                      get: (id, signal) =>
                        runtimeClient.getMemoryAnswerTask(id, signal)
                    },
                    taskId,
                    {
                      ...runtimeClient.memoryAnswerObservation,
                      signal: context.mcpReq.signal,
                      wait: "wait" in collection && collection.wait === true
                    }
                  )
                : await runtimeClient.getMemoryAnswerTask(
                    taskId,
                    context.mcpReq.signal
                  );
            validateMemoryAnswerTask(task, taskId);
            if (name === "memory_answer_cancel") {
              task = await runtimeClient.cancelMemoryAnswerTask(
                taskId,
                context.mcpReq.signal
              );
              validateMemoryAnswerTask(task, taskId);
              return jsonResponse({
                status:
                  task.status === "cancel_requested"
                    ? "cancel_requested"
                    : task.status === "accepted" || task.status === "running"
                      ? "pending"
                      : task.status === "completed" ||
                          task.status === "cancelled"
                        ? task.status
                        : "failed",
                task_id: task.id,
                expires_at: task.expiresAt
              });
            }
            const presentation = presentMemoryAnswerTask(task);
            if (
              presentation.status === "completed" &&
              "text" in presentation &&
              typeof presentation.text === "string"
            ) {
              return {
                content: [{ type: "text" as const, text: presentation.text }]
              };
            }
            return jsonResponse({ ...presentation });
          } catch (error) {
            return toolErrorResponse(
              error instanceof Error &&
                passThroughCollectionErrors.has(error.message)
                ? error.message
                : "Memory Answer task is unavailable or access is denied."
            );
          }
        }
      );
    }
    taskToolsRegistered = true;
  };

  const syncExposedTools = (capabilities: RuntimeToolCapabilities): void => {
    if (!supportsRuntimeTool(capabilities, "memory_workspaces")) {
      registeredTools.get("memory_workspaces")?.remove();
      registeredTools.delete("memory_workspaces");
    }
    const advertiseTeamRecall =
      !grok && capabilities.memoryAnswerTeamBackendAvailable === true;
    if (advertisedTeamRecall !== advertiseTeamRecall) {
      advertisedTeamRecall = advertiseTeamRecall;
      registeredTools.get("memory_answer")?.update({
        paramsSchema: memoryAnswerMcpSchema(advertisedTeamRecall, grok)
      });
    }
    for (const name of exposedTools(toolExposure, capabilities)) {
      if (grok && name !== "memory_answer") continue;
      if (!allTools.includes(name)) continue;
      if (!supportsRuntimeTool(capabilities, name)) continue;
      registerTool(name as LocalRuntimeToolName);
      if (name === "memory_answer") registerMemoryAnswerTaskTools();
    }
  };

  const applyCapabilityDiscovery = (discovery: CapabilityDiscovery): void => {
    discoveryInFlight = false;
    if (!capabilitiesNeedRefresh) return;
    if (discovery.ok) {
      runtimeCapabilities = discovery.capabilities;
      capabilitiesNeedRefresh = false;
      // After connect, each new registration sends tools/list_changed.
      syncExposedTools(runtimeCapabilities);
    } else if (!runtimeConfirmed) {
      runtimeAvailable = false;
    }
  };

  const openingDiscovery = await settledWithin(
    capabilityDiscovery,
    capabilityWaitMs
  );
  if (openingDiscovery) applyCapabilityDiscovery(openingDiscovery);
  else void capabilityDiscovery.then(applyCapabilityDiscovery);
  syncExposedTools(runtimeCapabilities);

  return server;
};
