import { newConversationsOnly } from "./historical-ingestion-windows.js";
import { resolveHistoricalCaptureRepositoryIdentity } from "./historical-repository-context.js";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";

import { MemoryApiClient } from "./index.js";
import {
  adaptMessages,
  currentClaudeTurn,
  isHumanUserMessage,
  turnBoundaryControl
} from "./claude-transcript-adapter.js";
import {
  transcriptIndex,
  verifiedTranscriptPath
} from "./claude-transcript-discovery.js";
import {
  coordinateClaudeSuccessorGeneration,
  journalClaudeTranscript,
  lookupClaudeArtifact,
  stableClaudeSourceComponents,
  type SourceArtifact
} from "./claude-transcript-source.js";
import type { RawConversationItemRequest } from "./conversation-source-types.js";
import {
  persistRawConversationItems,
  projectRawConversationItems
} from "./raw-conversation-items.js";
import type { ClaudeTranscriptWatcherSignal } from "./claude-transcript-watcher-signal.js";
import type { ClaudeWatcherState } from "./claude-transcript-types.js";

const componentCursorKey = (sessionId: string, componentId: string): string =>
  `${sessionId}\u0000${componentId}`;

export const processClaudeTranscriptSignal = async (
  client: MemoryApiClient,
  state: ClaudeWatcherState,
  signal: ClaudeTranscriptWatcherSignal,
  env: NodeJS.ProcessEnv = process.env,
  options: { managedProjection?: boolean } = {}
): Promise<"complete" | "waiting"> => {
  const transcriptPath = await verifiedTranscriptPath(
    signal.transcriptPath,
    signal.sourceSessionId,
    env
  );
  const mainCursor =
    state.cursors[componentCursorKey(signal.sourceSessionId, "main")]
      ?.messageCount ?? 0;
  const components = await stableClaudeSourceComponents({
    signal,
    mainTranscriptPath: transcriptPath,
    env
  });
  const mainIndex = await transcriptIndex(transcriptPath, state.activatedAt);
  if (mainCursor === 0 && mainIndex.activationTimestamp === null) {
    return mainIndex.hasUnterminatedTail ? "waiting" : "complete";
  }
  const activation = Date.parse(state.activatedAt);
  const initialArtifacts = new Map<string, SourceArtifact | null>();
  for (const component of components) {
    initialArtifacts.set(
      component.componentId,
      await lookupClaudeArtifact(
        client,
        signal.sourceSessionId,
        component.componentId
      )
    );
  }
  // Resolve recorded source evidence, never the delayed watcher's filesystem.
  // Existing logical sessions retain their assignment at the shared API boundary.
  const repositoryIdentity = [...initialArtifacts.values()].some(
    (artifact) => artifact === null
  )
    ? await resolveHistoricalCaptureRepositoryIdentity({
        sourceTime: null,
        cwd: signal.cwd,
        env,
        source: {
          sourceKind: "claude-code",
          externalSessionId: signal.sourceSessionId
        }
      })
    : undefined;
  const artifactsByComponent = await coordinateClaudeSuccessorGeneration({
    client,
    sourceSessionId: signal.sourceSessionId,
    components,
    artifacts: initialArtifacts
  });
  const allItems: RawConversationItemRequest[] = [];
  const cursorUpdates: Array<{
    key: string;
    value: { messageCount: number; updatedAt: string };
  }> = [];
  let capturedSessionId: string | null = null;
  let mainMessages: SessionMessage[] = [];
  let waitingForNewline = false;
  for (const component of components) {
    const cursorKey = componentCursorKey(
      signal.sourceSessionId,
      component.componentId
    );
    const cursor = state.cursors[cursorKey]?.messageCount ?? 0;
    const index =
      component.componentId === "main"
        ? mainIndex
        : await transcriptIndex(component.transcriptPath, state.activatedAt);
    waitingForNewline ||= index.hasUnterminatedTail;
    if (cursor === 0 && index.activationTimestamp === null) continue;
    const artifact = await journalClaudeTranscript({
      env,
      client,
      signal,
      repositoryIdentity,
      transcriptPath: component.transcriptPath,
      index,
      componentId: component.componentId,
      componentRole: component.role,
      parentComponentId: component.parentComponentId,
      futureCaptureOnly: env.KOED_HEADLESS_FUTURE_CAPTURE_ONLY === "1",
      startAtActivation: newConversationsOnly(env),
      artifact: artifactsByComponent.get(component.componentId) ?? null
    });
    if (!artifact.sessionId) {
      throw new Error("Claude journal did not resolve its Captured Session");
    }
    if (capturedSessionId && capturedSessionId !== artifact.sessionId) {
      throw new Error("Claude source components resolved different sessions");
    }
    capturedSessionId = artifact.sessionId;
    artifactsByComponent.set(component.componentId, artifact);
    // The SDK can parse a final record before the transcript contains its newline.
    const messages =
      index.pendingMessageId !== null &&
      component.messages.at(-1)?.uuid === index.pendingMessageId &&
      !index.timestamps.has(index.pendingMessageId)
        ? component.messages.slice(0, -1)
        : component.messages;
    if (messages.length > cursor) {
      allItems.push(
        ...adaptMessages({
          messages,
          sessionId: signal.sourceSessionId,
          capturedSessionId,
          cwd: signal.cwd,
          timestamps: index.timestamps,
          envelopes: index.envelopes,
          managed: options.managedProjection !== undefined,
          observedAt: signal.observedAt ?? new Date().toISOString(),
          minimumMessageIndex: cursor,
          ...(cursor === 0 ? { activationTime: activation } : {}),
          componentId: component.componentId
        })
      );
    }
    cursorUpdates.push({
      key: cursorKey,
      value: {
        messageCount: messages.length,
        updatedAt: new Date().toISOString()
      }
    });
    if (component.componentId === "main") mainMessages = messages;
  }
  const artifacts = [...artifactsByComponent.values()].filter(
    (artifact): artifact is SourceArtifact => artifact !== null
  );
  const mainArtifact =
    artifacts.find((artifact) => artifact.sourceComponentId === "main") ??
    artifacts[0];
  // A Stop may precede the final flush. Include trailing assistant and tool
  // records, but never cross a later human request, even after a restart.
  const nextRequest = signal.boundaryHook
    ? mainMessages.findIndex((message) => {
        const position = mainIndex.userPositions.get(message.uuid);
        if (!position) return false;
        const later =
          signal.boundaryOffset !== undefined
            ? position.offset >= signal.boundaryOffset
            : Date.parse(mainIndex.timestamps.get(message.uuid)!) >
              Date.parse(signal.observedAt ?? "");
        return later && isHumanUserMessage(message);
      })
    : -1;
  const frontier =
    nextRequest < 0
      ? undefined
      : mainIndex.userPositions.get(mainMessages[nextRequest]!.uuid);
  const completedMessages =
    nextRequest < 0 ? mainMessages : mainMessages.slice(0, nextRequest);
  const currentTurn = currentClaudeTurn(completedMessages, mainIndex.envelopes);
  if (
    !waitingForNewline &&
    capturedSessionId &&
    currentTurn &&
    mainArtifact &&
    (!frontier || frontier.offset > mainArtifact.journalStartOffset) &&
    (signal.turnBoundary === true ||
      ["Stop", "StopFailure", "SessionEnd"].includes(
        signal.hookEventName ?? ""
      ))
  ) {
    allItems.push(
      turnBoundaryControl({
        signal,
        capturedSessionId,
        externalTurnId: currentTurn.id,
        frontierOffset: frontier?.offset ?? mainArtifact.providerCursorOffset,
        frontierLine: frontier?.line ?? mainArtifact.providerCursorLine,
        sourceSequence: completedMessages.length * 1_000 - 1,
        nativeOutcome: currentTurn.outcome
      })
    );
  }
  if (allItems.length > 0) {
    if (!capturedSessionId) {
      throw new Error("Claude capture did not resolve its Captured Session");
    }
    const persisted = await persistRawConversationItems(
      client,
      allItems,
      `Claude session ${signal.sourceSessionId}`
    );
    await projectRawConversationItems(
      client,
      persisted,
      `Claude session ${signal.sourceSessionId}`
    );
  }
  if (options.managedProjection) {
    for (const artifact of artifacts) {
      const released = await client.releaseManagedJournalProjection({
        sessionId: artifact.sessionId,
        artifactId: artifact.id,
        sourceOffset: artifact.providerCursorOffset
      });
      await projectRawConversationItems(
        client,
        released.conversationItemIds.map((id) => ({ id })),
        `managed Claude journal ${artifact.id}`
      );
    }
  }
  if (
    !waitingForNewline &&
    signal.hookEventName === "SessionEnd" &&
    artifacts.length > 0
  ) {
    for (const artifact of artifacts) {
      await client.finalizeConversationSourceArtifact(artifact.id, {
        expectedProviderOffset: artifact.providerCursorOffset,
        expectedProviderLine: artifact.providerCursorLine
      });
    }
    const sourceGenerationId = artifacts[0]?.sourceGenerationId;
    if (!sourceGenerationId) {
      throw new Error("claude_source_generation_identity_missing");
    }
    await client.finalizeConversationSourceSet(sourceGenerationId);
  }
  for (const update of cursorUpdates) {
    state.cursors[update.key] = update.value;
  }
  return waitingForNewline ? "waiting" : "complete";
};
