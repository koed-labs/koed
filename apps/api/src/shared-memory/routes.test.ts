import { contentPolicyReviewFixture } from "./test-fixtures/rule-content-policy-review.js";
import { publisherTakeoverReviewFixture } from "./test-fixtures/publisher-takeover-review.js";
import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import type {
  CollaborationRepository,
  DeviceCredentialAuthContext,
  HighRiskActionRepository,
  PendingShareRecord,
  SharedMemoryConsentRecord,
  SharedMemoryGrantRecord,
  SharedMemoryPolicyRecord,
  SharedMemoryReadResult,
  SharedMemoryRepository,
  SharedMemoryRepresentationRecord,
  TeamConversationSourceGrantRecord,
  TeamConversationSourceRepository,
  UserRecord
} from "@koed-labs/db";
import {
  SHARED_MEMORY_AUTHORITY,
  SharedMemoryAuthorizationError
} from "@koed-labs/db";
import {
  pendingShareSchema,
  sharingRulePublisherTakeoverReviewInputSchema,
  sharingRulePublisherTakeoverReviewSchema,
  sharedMemoryPublisherTakeoverActionGrantBinding,
  sharingRuleDetailReviewSchema,
  unresolvedTeamRepositorySnapshot,
  sharedMemoryGrantScopedPrincipalId,
  sharedMemoryGrantScopedSourceId,
  sharedMemoryCeilingAuthorizes,
  sharedMemoryRepresentationsForCeiling,
  teamRepositorySnapshotReviewSchema,
  SharedMemoryConflictError
} from "@koed-labs/shared";
import Fastify, { type FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  registerSharedMemoryRoutes,
  type SharedMemoryRouteContext
} from "./routes.js";
import {
  SHARED_MEMORY_WORKSPACE_INDEX_MAX_LIMIT,
  SHARED_MEMORY_WORKSPACE_INDEX_MAX_OFFSET
} from "./schemas.js";

const iso = "2026-07-17T00:00:00.000Z";
const hash = "a".repeat(64);

const jsonBody = <T>(response: { body: string }): T =>
  JSON.parse(response.body) as T;

type SharedMemoryPersistedPreviewRecord = Awaited<
  ReturnType<SharedMemoryRepository["createAuthoritativeSourcePreview"]>
>;

const createFixture = () => {
  const ids = {
    alice: randomUUID(),
    bob: randomUUID(),
    carol: randomUUID(),
    teamA: randomUUID(),
    teamB: randomUUID(),
    workspaceA: randomUUID(),
    workspaceB: randomUUID(),
    logicalMemory: randomUUID(),
    remoteReplica: randomUUID(),
    consent: randomUUID(),
    grant: randomUUID(),
    logicalGrant: randomUUID(),
    representation: randomUUID(),
    preview: randomUUID(),
    lcmPreview: randomUUID(),
    source: randomUUID(),
    sourceArtifact: randomUUID(),
    sourceRevision: randomUUID(),
    sourceSession: randomUUID(),
    sessionAuthority: randomUUID(),
    actionGrantAuthority: randomUUID()
  };

  const user = (id: string, name: string): UserRecord => ({
    id,
    email: `${name.toLowerCase()}@example.test`,
    displayName: name,
    passwordHash: null
  });
  const users = new Map<string, UserRecord>([
    [ids.alice, user(ids.alice, "Alice")],
    [ids.bob, user(ids.bob, "Bob")],
    [ids.carol, user(ids.carol, "Carol")]
  ]);

  const companionScope = {
    scope: "team" as const,
    kind: "shared_session_discussion" as const,
    teamId: ids.teamA,
    teamWorkspaceId: ids.workspaceA,
    logicalMemoryId: ids.logicalMemory,
    shareGrantId: ids.grant
  };
  const capturedSource = {
    kind: "captured_session" as const,
    sessionId: ids.sourceSession,
    logicalMemoryId: ids.logicalMemory
  };
  const capturedSourceCapabilities = [
    "lcm_rollups" as const,
    "lcm_leaves" as const,
    "memory_events" as const,
    "curated_assertions" as const
  ];

  let grantVersion = 1;
  let updatedRepositorySnapshot: SharedMemoryGrantRecord["repositorySnapshot"];
  let revoked = false;
  let maximumFidelity: "memory_events" | "lcm_leaves" | "lcm_rollups" =
    "memory_events";
  let includeCuratedMemory = false;
  let repositoryCalls = 0;
  let personalNoteUpload:
    | Parameters<SharedMemoryRepository["persistPersonalNoteSourceArtifact"]>[1]
    | null = null;
  let continuousNoteAdvancement:
    | Parameters<
        SharedMemoryRepository["advanceContinuousPersonalNoteRevision"]
      >[1]
    | null = null;
  let sourceGrantVersion = 0;
  let sourceGrantLifecycle: "active" | "revoked" = "active";
  let lastListInput:
    | {
        teamId: string;
        teamWorkspaceId: string;
        limit: number;
        offset: number;
      }
    | undefined;
  let lastOwnerListInput:
    | { logicalMemoryId: string; limit: number; offset: number }
    | undefined;
  const browserAuthorityReferenceIds: string[] = [];
  const cumulativeMaterializations: string[][] = [];

  const materializedLayers = (
    ceiling: "memory_events" | "lcm_leaves" | "lcm_rollups",
    curated: boolean
  ) => [
    ...sharedMemoryRepresentationsForCeiling(ceiling),
    ...(curated ? (["curated_assertions"] as const) : [])
  ];

  const policyRecord = (
    scope: SharedMemoryPolicyRecord["scope"],
    nextMaximumFidelity: SharedMemoryPolicyRecord["maximumFidelity"],
    nextIncludeCuratedMemory: boolean
  ): SharedMemoryPolicyRecord => ({
    id: randomUUID(),
    policyId: randomUUID(),
    scope,
    logicalMemoryId: scope === "source_owner" ? ids.logicalMemory : null,
    sourceOwnerPrincipalId:
      scope === "source_owner" ? `user:${ids.alice}` : null,
    teamId: scope === "source_owner" ? null : ids.teamA,
    teamWorkspaceId: scope === "workspace" ? ids.workspaceA : null,
    version: 1,
    maximumFidelity: nextMaximumFidelity,
    includeCuratedMemory: nextIncludeCuratedMemory,
    policyHash: hash,
    effectiveAt: iso,
    supersededAt: null
  });

  const grantRecord = (): SharedMemoryGrantRecord => ({
    ...(updatedRepositorySnapshot
      ? { repositorySnapshot: updatedRepositorySnapshot }
      : {}),
    source: capturedSource,
    sourceRevisionId: ids.sourceRevision,
    sourceCapabilities: capturedSourceCapabilities,
    activationRepresentation: "memory_events",
    mode: "continuous",
    id: ids.grant,
    logicalGrantId: ids.logicalGrant,
    logicalMemoryId: ids.logicalMemory,
    remoteReplicaId: ids.remoteReplica,
    ownerUserId: ids.alice,
    ownerPrincipalId: `user:${ids.alice}`,
    sessionId: randomUUID(),
    teamId: ids.teamA,
    teamWorkspaceId: ids.workspaceA,
    consentId: ids.consent,
    displayTitle: "Shared Memory",
    sourceOwnerPolicyId: randomUUID(),
    sourceOwnerPolicyVersion: 1,
    teamPolicyId: randomUUID(),
    teamPolicyVersion: 1,
    workspacePolicyId: randomUUID(),
    workspacePolicyVersion: 1,
    maximumFidelity,
    includeCuratedMemory,
    fidelityPolicyRevision: 1,
    contentPolicyVersion: 1,
    classifierVersion: 1,
    sourceRevision: 1,
    grantVersion,
    lifecycle: revoked ? "revoked" : "active",
    creatorAuthority: `browser_session:${ids.sessionAuthority}`,
    grantedByUserId: ids.alice,
    createdAt: iso,
    updatedAt: iso,
    revokedAt: revoked ? iso : null,
    companionScope
  });

  const ownedRecord = (): NonNullable<
    Awaited<ReturnType<SharedMemoryRepository["getOwnerShare"]>>
  > => ({
    kind: "grant",
    grant: grantRecord(),
    sourceAccess: null,
    summary: {
      source: capturedSource,
      sourceSessionId: ids.sourceSession,
      companionThreadId: null,
      sourceTitle: "Owned Conversation",
      teamName: "Team",
      workspaceName: "Workspace",
      workspaceContentAccess: "unavailable",
      mode: "continuous",
      authorizedPreview: null,
      lastReadyRevision: 1,
      lastSuccessfulUpdateAt: iso,
      workspaceExclusion: null,
      sharingReasons: [
        {
          id: ids.logicalGrant,
          kind: "direct",
          rule: null,
          consentId: ids.consent,
          consentVersion: 1,
          mode: "continuous",
          updateState: "paused",
          maximumFidelity: "memory_events",
          includeCuratedMemory: false,
          permittedRepresentations: [
            "memory_events",
            "lcm_leaves",
            "lcm_rollups"
          ],
          maximumAuthorizedSourceRevision: null,
          expiresAt: null,
          repositorySnapshot: unresolvedTeamRepositorySnapshot(),
          repositorySnapshotSourceRevision: 1,
          publishedRepresentations: [
            {
              representation: "memory_events",
              sourceRevision: 1,
              recordVersion: 1,
              state: "available"
            }
          ]
        }
      ]
    }
  });

  const representationRecord = (
    representation: SharedMemoryRepresentationRecord["representation"] = "memory_events"
  ): SharedMemoryRepresentationRecord => ({
    source: capturedSource,
    id: ids.representation,
    shareGrantId: ids.grant,
    consentId: ids.consent,
    sourcePreviewId: ids.preview,
    sourceArtifactId: randomUUID(),
    sanitizedSourcePreviewId: randomUUID(),
    privacyClassifierGenerationId: randomUUID(),
    privacyClassifierHash: hash,
    effectivePrivacyPolicyHash: hash,
    sourceManifestHash: hash,
    sanitizedContentHash: hash,
    teamId: ids.teamA,
    teamWorkspaceId: ids.workspaceA,
    logicalMemoryId: ids.logicalMemory,
    sourceRevisionId: ids.sourceRevision,
    representation,
    sourceRevision: 1,
    sourceRevisionHash: hash,
    provenanceHash: hash,
    sourceOwnerPolicyId: randomUUID(),
    sourceOwnerPolicyVersion: 1,
    teamPolicyId: randomUUID(),
    teamPolicyVersion: 1,
    workspacePolicyId: randomUUID(),
    workspacePolicyVersion: 1,
    fidelityPolicyRevision: 1,
    contentPolicyVersion: 1,
    classifierVersion: 1,
    recordVersion: 1,
    state: "available",
    chunkCount: 1,
    createdAt: iso,
    updatedAt: iso,
    availableAt: iso,
    staleAt: null,
    invalidatedAt: null,
    invalidationReasonCode: null
  });

  const previewRecord = (
    input: {
      logicalMemoryId: string;
      remoteReplicaId: string;
      teamId: string;
      teamWorkspaceId: string;
      representation: SharedMemoryPersistedPreviewRecord["representation"];
      maximumFidelity: SharedMemoryPersistedPreviewRecord["maximumFidelity"];
      includeCuratedMemory: boolean;
    } = {
      logicalMemoryId: ids.logicalMemory,
      remoteReplicaId: ids.remoteReplica,
      teamId: ids.teamA,
      teamWorkspaceId: ids.workspaceA,
      representation: "memory_events",
      maximumFidelity: "memory_events",
      includeCuratedMemory: false
    }
  ): SharedMemoryPersistedPreviewRecord => ({
    source: capturedSource,
    sourceRevisionId: ids.sourceRevision,
    sourceCapabilities: capturedSourceCapabilities,
    activationRepresentation: input.representation,
    mode: "continuous",
    previewId:
      input.representation === "lcm_leaves" ? ids.lcmPreview : ids.preview,
    previewHash: hash,
    artifactId: randomUUID(),
    artifactHash: hash,
    logicalMemoryId: input.logicalMemoryId,
    remoteReplicaId: input.remoteReplicaId,
    ownerUserId: ids.alice,
    ownerPrincipalId: `user:${ids.alice}`,
    teamId: input.teamId,
    teamWorkspaceId: input.teamWorkspaceId,
    representation: input.representation,
    maximumFidelity: input.maximumFidelity,
    includeCuratedMemory: input.includeCuratedMemory,
    previewRevision: 1,
    binding: binding(),
    manifest: [
      {
        sourceId: ids.source,
        sourceTable:
          input.representation === "memory_events"
            ? "memory_events"
            : input.representation === "curated_assertions"
              ? "curated_memory_assertions"
              : "memory_nodes",
        itemType:
          input.representation === "lcm_leaves"
            ? "lcm_leaf"
            : input.representation === "lcm_rollups"
              ? "lcm_rollup"
              : input.representation === "curated_assertions"
                ? "curated_assertion"
                : "user_message",
        sourceCursor: 1,
        revisionHash: hash,
        occurredAt: iso,
        sourceEventId:
          input.representation === "memory_events" ? ids.source : null,
        sourceNodeId:
          input.representation === "lcm_leaves" ||
          input.representation === "lcm_rollups"
            ? ids.source
            : null
      }
    ],
    manifestHash: hash,
    items: [
      {
        itemType:
          input.representation === "lcm_leaves"
            ? "lcm_leaf"
            : input.representation === "lcm_rollups"
              ? "lcm_rollup"
              : input.representation === "curated_assertions"
                ? "curated_assertion"
                : "user_message",
        schemaVersion: 1,
        sourceId: ids.source,
        sourceLogicalMemoryId: input.logicalMemoryId,
        sourceRevision: 1,
        occurredAt: iso,
        content:
          input.representation === "lcm_leaves"
            ? {
                title: "Local summary",
                summaryText: "Generated by the connected AI Client.",
                lexicalAnchors: ["connected AI Client"],
                sourceIds: [ids.source]
              }
            : input.representation === "lcm_rollups"
              ? {
                  title: "Local rollup",
                  summaryText: "Generated by the connected AI Client.",
                  lexicalAnchors: ["connected AI Client"],
                  sourceIds: [ids.source]
                }
              : input.representation === "curated_assertions"
                ? {
                    assertionText: "Server-loaded curated assertion",
                    topicTitle: "Curated fixture",
                    tags: ["fixture"],
                    sourceCount: 1
                  }
                : { text: "server-loaded source" }
      }
    ],
    sourceContentHash: hash,
    sourceRevision: 1,
    sourceHash: hash,
    syncRelationshipId: randomUUID(),
    deviceProvenanceHash: hash,
    createdAt: iso
  });

  const readResult = (
    representation: SharedMemoryRepresentationRecord["representation"],
    page?: {
      direction: "older" | "newer";
      boundary?: number;
      limit: number;
    }
  ): SharedMemoryReadResult => {
    const itemCount = 1;
    const boundary =
      page?.boundary ?? (page?.direction === "newer" ? 0 : itemCount);
    if (boundary > itemCount) {
      throw new SharedMemoryConflictError("Source page is out of range");
    }
    const itemOffset =
      page?.direction === "newer"
        ? boundary
        : Math.max(0, boundary - (page?.limit ?? itemCount));
    const itemEnd =
      page?.direction === "newer"
        ? Math.min(itemCount, boundary + (page?.limit ?? itemCount))
        : boundary;
    return {
      grant: grantRecord(),
      representation: representationRecord(representation),
      items: [
        {
          itemType:
            representation === "lcm_leaves"
              ? ("lcm_leaf" as const)
              : representation === "lcm_rollups"
                ? ("lcm_rollup" as const)
                : representation === "curated_assertions"
                  ? ("curated_assertion" as const)
                  : ("tool_result" as const),
          schemaVersion: 1 as const,
          sourceId: ids.source,
          sourceLogicalMemoryId: ids.logicalMemory,
          sourceRevision: 1,
          occurredAt: iso,
          content:
            representation === "lcm_leaves" || representation === "lcm_rollups"
              ? {
                  title: "Fixture summary",
                  summaryText: "A complete sanitized summary.",
                  lexicalAnchors: ["complete summary"],
                  sourceIds: [ids.source]
                }
              : representation === "curated_assertions"
                ? {
                    assertionText: "A curated fixture assertion.",
                    topicTitle: "Fixture",
                    tags: ["fixture"],
                    sourceCount: 1
                  }
                : {
                    toolName: "fixture_tool",
                    toolCallId: "call-shared-route-fixture",
                    payload: {
                      authorization: "[SECRET]",
                      note: "Bearer [SECRET]"
                    }
                  }
        }
      ].slice(itemOffset, itemEnd),
      sourcePage: { itemOffset, itemCount },
      freshness: "fresh",
      companionScope
    };
  };

  const consentRecord = (): SharedMemoryConsentRecord => ({
    source: capturedSource,
    sourceRevisionId: ids.sourceRevision,
    sourceCapabilities: capturedSourceCapabilities,
    activationRepresentation: "memory_events",
    id: ids.consent,
    previewId: ids.preview,
    logicalMemoryId: ids.logicalMemory,
    remoteReplicaId: ids.remoteReplica,
    sourceOwnerPrincipalId: `user:${ids.alice}`,
    teamId: ids.teamA,
    teamWorkspaceId: ids.workspaceA,
    sourceOwnerPolicyId: randomUUID(),
    sourceOwnerPolicyVersion: 1,
    teamPolicyId: randomUUID(),
    teamPolicyVersion: 1,
    workspacePolicyId: randomUUID(),
    workspacePolicyVersion: 1,
    mode: "snapshot",
    state: "active",
    consentVersion: 1,
    maximumFidelity,
    includeCuratedMemory,
    previewRevision: 1,
    previewHash: hash,
    sourceRevision: 1,
    maximumAuthorizedSourceRevision: 1,
    sourceHash: hash,
    fidelityPolicyRevision: 1,
    fidelityPolicyHash: hash,
    contentPolicyVersion: 1,
    contentPolicyHash: hash,
    classifierVersion: 1,
    classifierHash: hash,
    sourceContentHash: hash,
    createdAt: iso,
    updatedAt: iso,
    activatedAt: iso,
    revokedAt: null
  });

  const repository: SharedMemoryRepository = {
    async readmitRepositorySharingRuleMember() {
      throw new Error("Unexpected retained source admission");
    },
    async prepareRepositorySharingRuleMemberReadmission() {
      throw new Error("Unexpected existing source preparation");
    },
    async getRepositorySharingRuleMemberReadmissionAuthority() {
      throw new Error("Unexpected member readmission authority lookup");
    },
    async listRepositorySharingRuleMemberInventory() {
      throw new Error("Unexpected publisher member inventory");
    },
    async getSharingRulePublisherTakeoverReview() {
      return null;
    },
    async takeOverSharingRulePublisher() {
      throw new Error("Unexpected publisher takeover");
    },
    async getWorkspaceConversationRestorationReview() {
      return null;
    },
    async restoreWorkspaceConversation() {
      throw new Error("Unexpected Workspace restoration");
    },
    async getWorkspaceConversationExclusionReview() {
      return null;
    },
    async excludeWorkspaceConversation() {
      throw new Error("Unexpected Workspace exclusion");
    },
    async prepareRetainedSharingRulePublication() {
      throw new Error("Unexpected retained publication preparation");
    },
    async getSharingRuleContentPolicyReview() {
      return null;
    },
    async amendSharingRuleContentPolicy() {
      throw new Error("Unexpected rule content-policy amendment");
    },
    async getSharingRuleDetailReview() {
      return null;
    },
    async amendSharingRuleDetail() {
      throw new Error("Unexpected rule detail amendment");
    },
    async listOwnedRepositorySharingRules() {
      return { rules: [], nextCursor: null };
    },
    async getRepositorySharingRuleControlReview() {
      return null;
    },
    async controlRepositorySharingRule() {
      throw new Error("Unexpected Git Anchor group control");
    },
    async cancelRepositorySharingRuleMutation() {
      throw new Error("Unexpected member mutation settlement");
    },
    async inspectRepositorySharingRuleMembers() {
      throw new Error("Unexpected member inspection");
    },
    async resolveRepositorySharingRuleSource() {
      throw new Error("Unexpected portable source resolution");
    },
    async refreshRepositorySharingRuleMemberContext() {
      throw new Error("Unexpected member context refresh");
    },
    async getRepositorySharingRuleCreationReview() {
      return null;
    },
    async createRepositorySharingRule() {
      throw new Error("Unexpected Git Anchor rule creation");
    },
    async getConversationSharingRuleCreationReview() {
      return null;
    },
    async createPendingConversationSharingRule() {
      throw new Error("Unexpected rule creation");
    },
    async createPendingRepositoryRuleMember() {
      throw new Error("Unexpected source member admission");
    },
    async getConversationSharingRuleControlReview() {
      return null;
    },
    async controlConversationSharingRule() {
      throw new Error("Unexpected rule control");
    },
    async reconcileSharingRuleMembers() {
      return { processed: 0, prepared: 0, unresolved: 0, failed: 0 };
    },
    async prepareSharingRuleMember() {
      throw new Error("Rule publication is not exposed by this route fixture");
    },
    async createConversationSharingRule() {
      throw new Error(
        "Conversation sharing rules are not exposed by this route fixture"
      );
    },
    async reviewGrantRepositorySnapshot(actor, input) {
      repositoryCalls += 1;
      if (
        actor.userId !== ids.alice ||
        input.shareGrantId !== ids.grant ||
        revoked
      )
        throw new SharedMemoryAuthorizationError();
      return {
        shareGrantId: ids.grant,
        teamId: ids.teamA,
        teamWorkspaceId: ids.workspaceA,
        grantVersion,
        sourceRevision: 1,
        representationId: ids.grant,
        representationVersion: 1,
        assignmentVersion: 1,
        sourceContextHash: "a".repeat(64),
        currentSnapshot: {
          version: 1,
          classification: "portable_repository",
          fingerprint: "gr_reviewed_project",
          label: null,
          branchObservation: null
        }
      };
    },
    async updateGrantRepositorySnapshot(actor, input) {
      repositoryCalls += 1;
      if (
        actor.userId !== ids.alice ||
        input.shareGrantId !== ids.grant ||
        revoked
      )
        throw new SharedMemoryAuthorizationError();
      if (input.expected.grantVersion !== grantVersion)
        throw new SharedMemoryConflictError();
      updatedRepositorySnapshot = input.expected.currentSnapshot;
      grantVersion += 1;
      return grantRecord();
    },
    async createSharedMemoryCandidatePreview() {
      return null;
    },
    async createPendingShare(actor, input) {
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError();
      }
      return {
        source: input.source,
        sourceCapabilities: input.sourceCapabilities,
        activationRepresentation: input.activationRepresentation,
        id: randomUUID(),
        mutationId: input.mutationId,
        logicalGrantId: input.logicalGrantId,
        consentId: input.consentId,
        logicalMemoryId: input.logicalMemoryId,
        teamId: input.teamId,
        teamWorkspaceId: input.teamWorkspaceId,
        representation: input.activationRepresentation,
        maximumFidelity: input.maximumFidelity,
        includeCuratedMemory: input.includeCuratedMemory,
        mode: input.mode,
        sourceRevision: 1,
        state: "preparing",
        stage: "accepted",
        workspaceAccessState: "none",
        sourceUpdateState: "preparing",
        operationVersion: 1,
        attemptCount: 0,
        redactedFailureCode: null,
        lastProgressAt: iso,
        createdAt: iso,
        updatedAt: iso,
        activatedAt: null,
        revokedAt: null,
        grantId: null,
        grantVersion: null
      };
    },
    async createPendingFidelityChange(actor, input) {
      if (
        actor.userId !== ids.alice ||
        input.shareGrantId !== ids.grant ||
        input.expectedGrantVersion !== grantVersion
      ) {
        throw new SharedMemoryAuthorizationError();
      }
      maximumFidelity = input.maximumFidelity;
      includeCuratedMemory = input.includeCuratedMemory;
      return {
        source: input.source,
        sourceCapabilities: input.sourceCapabilities,
        activationRepresentation: input.activationRepresentation,
        id: randomUUID(),
        mutationId: input.mutationId,
        logicalGrantId: ids.logicalGrant,
        consentId: input.consentId,
        logicalMemoryId: input.logicalMemoryId,
        teamId: input.teamId,
        teamWorkspaceId: input.teamWorkspaceId,
        representation: input.maximumFidelity,
        maximumFidelity: input.maximumFidelity,
        includeCuratedMemory: input.includeCuratedMemory,
        mode: input.mode,
        sourceRevision: 1,
        state: "preparing",
        stage: "accepted",
        workspaceAccessState: "active",
        sourceUpdateState: "preparing",
        operationVersion: 1,
        attemptCount: 0,
        redactedFailureCode: null,
        lastProgressAt: iso,
        createdAt: iso,
        updatedAt: iso,
        activatedAt: null,
        revokedAt: null,
        grantId: ids.grant,
        grantVersion
      };
    },
    async processPendingShares() {
      return { claimed: 0, activated: 0, waiting: 0, failed: 0 };
    },
    async getNextPendingShareWorkAt() {
      return null;
    },
    async controlPendingShare() {
      throw new SharedMemoryAuthorizationError();
    },
    async listOwnerShares(actor, input) {
      return {
        entries: actor.userId === ids.alice ? [ownedRecord()] : [],
        limit: input.limit,
        hasMore: false,
        snapshotAt: iso,
        next: null
      };
    },
    async getOwnerShare(actor, input) {
      return actor.userId === ids.alice &&
        input.kind === "grant" &&
        input.id === ids.grant
        ? ownedRecord()
        : null;
    },
    async readOwnerSharePreview() {
      return null;
    },
    async getSharedMemoryCandidatePreviewAdmission() {
      return null;
    },
    async getSharedMemoryPreviewAdmission() {
      return null;
    },
    async getSharedMemoryShareReview() {
      return null;
    },
    async getSharedMemoryPendingShareReview() {
      return null;
    },
    async getSharedMemoryFidelityChangeReview() {
      return null;
    },
    async getSharedMemoryRevokeReview() {
      return null;
    },
    async listPendingSemanticPrivacyTargets() {
      return [];
    },
    async readPendingSemanticPrivacyTarget() {
      return null;
    },
    async claimSemanticPrivacyTarget() {
      return null;
    },
    async renewSemanticPrivacyClaim() {
      return null;
    },
    async releaseSemanticPrivacyClaim() {
      return false;
    },
    async initializeSemanticPrivacyManifest() {
      return [];
    },
    async attachSemanticPrivacyChunkResult() {
      throw new Error("not used by route tests");
    },
    async listSemanticPrivacyManifest() {
      return [];
    },
    async storeSanitizedSemanticPreview() {
      throw new Error("not used by route tests");
    },
    async markSemanticPrivacyTargetFailed() {
      return false;
    },
    async deferSemanticPrivacyTarget() {
      return null;
    },
    async getNextSemanticPrivacyWorkAt() {
      return null;
    },
    async getSemanticPrivacyBacklogDiagnostics() {
      return {
        counts: {
          pending: 0,
          leased: 0,
          deferred: 0,
          ready: 0,
          failed: 0,
          stale: 0,
          invalidated: 0
        },
        bySchedulingClass: { foreground: 0, background: 0 },
        byWorkReason: {
          share_activation: 0,
          source_revision_classification: 0,
          policy_remasking: 0,
          classifier_rematerialization: 0,
          background_repair: 0
        },
        oldestBackgroundWaitMs: null,
        completionEstimate: {
          status: "unavailable",
          reason: "insufficient_measured_throughput"
        }
      };
    },
    async tryAcquireSemanticPrivacyFinalizationLease() {
      return null;
    },
    async invalidateSemanticPreview() {
      return false;
    },
    async invalidateStaleSemanticPreviews() {
      return { invalidated: 0 };
    },
    async reconcileReadySemanticRepresentations() {
      return { materialized: 0, skipped: 0 };
    },
    async rewrapTeamRepresentationChunkBatch() {
      return {
        processedRows: 0,
        rewrappedRows: 0,
        wouldRewrapRows: 0,
        failedRows: 0,
        done: true,
        nextCursorId: null
      };
    },
    async createAuthoritativeSourcePreview(actor, input) {
      repositoryCalls += 1;
      if (
        actor.userId !== ids.alice ||
        input.logicalMemoryId !== ids.logicalMemory ||
        input.remoteReplicaId !== ids.remoteReplica ||
        input.teamId !== ids.teamA ||
        input.teamWorkspaceId !== ids.workspaceA
      ) {
        throw new SharedMemoryAuthorizationError("private preview detail");
      }
      if (input.authority.source === "browser_session") {
        browserAuthorityReferenceIds.push(input.authority.referenceId);
      }
      return previewRecord({
        ...input,
        representation: input.activationRepresentation
      });
    },
    async persistPersonalNoteSourceArtifact(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError();
      }
      personalNoteUpload = input;
      return {
        ...previewRecord({
          logicalMemoryId: input.candidate.logicalMemoryId,
          remoteReplicaId: ids.remoteReplica,
          teamId: ids.teamA,
          teamWorkspaceId: ids.workspaceA,
          representation: "memory_events",
          maximumFidelity: "memory_events",
          includeCuratedMemory: false
        }),
        source: input.candidate.source,
        logicalMemoryId: input.candidate.logicalMemoryId,
        remoteReplicaId: null,
        syncRelationshipId: null,
        sourceRevision: 1
      };
    },
    async advanceContinuousPersonalNoteRevision(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError();
      }
      continuousNoteAdvancement = input;
      const pendingShare: PendingShareRecord = {
        source: input.candidate.source,
        sourceCapabilities: input.candidate.sourceCapabilities,
        activationRepresentation: input.candidate.activationRepresentation,
        id: randomUUID(),
        mutationId: input.mutationId,
        logicalGrantId: ids.logicalGrant,
        consentId: ids.consent,
        logicalMemoryId: input.candidate.logicalMemoryId,
        teamId: ids.teamA,
        teamWorkspaceId: ids.workspaceA,
        representation: "memory_events",
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        mode: "continuous",
        sourceRevision: input.candidate.sourceRevision,
        state: "preparing",
        stage: "accepted",
        workspaceAccessState: "active",
        sourceUpdateState: "preparing",
        operationVersion: 2,
        attemptCount: 0,
        redactedFailureCode: null,
        lastProgressAt: iso,
        createdAt: iso,
        updatedAt: iso,
        activatedAt: iso,
        revokedAt: null,
        grantId: ids.grant,
        grantVersion: 1
      };
      return {
        pendingShares: [pendingShare],
        outcomes: [
          {
            shareGrantId: ids.grant,
            status: "accepted",
            pendingShareId: pendingShare.id
          }
        ],
        nextShareGrantId: null
      };
    },
    async putSourceOwnerPolicy(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError("private owner detail");
      }
      return policyRecord(
        "source_owner",
        input.maximumFidelity,
        input.includeCuratedMemory
      );
    },
    async putTeamPolicy(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError("private manager detail");
      }
      maximumFidelity = input.maximumFidelity;
      includeCuratedMemory = input.includeCuratedMemory;
      return policyRecord(
        "team",
        input.maximumFidelity,
        input.includeCuratedMemory
      );
    },
    async putWorkspacePolicy(actor, input) {
      repositoryCalls += 1;
      if (
        actor.userId !== ids.alice ||
        input.teamId !== ids.teamA ||
        input.teamWorkspaceId !== ids.workspaceA
      ) {
        throw new SharedMemoryAuthorizationError("private workspace detail");
      }
      maximumFidelity = input.maximumFidelity;
      includeCuratedMemory = input.includeCuratedMemory;
      return policyRecord(
        "workspace",
        input.maximumFidelity,
        input.includeCuratedMemory
      );
    },
    async createSourceOwnerConsent(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError("private owner detail");
      }
      if (
        input.preview.previewId !== ids.preview ||
        input.preview.previewHash !== hash
      ) {
        throw new SharedMemoryAuthorizationError("private preview detail");
      }
      if (input.authority.source === "browser_session") {
        browserAuthorityReferenceIds.push(input.authority.referenceId);
      }
      maximumFidelity = input.maximumFidelity;
      includeCuratedMemory = input.includeCuratedMemory;
      return consentRecord();
    },
    async createShareGrant(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError("private owner detail");
      }
      if (input.authority.source === "browser_session") {
        browserAuthorityReferenceIds.push(input.authority.referenceId);
      }
      cumulativeMaterializations.push(
        materializedLayers(maximumFidelity, includeCuratedMemory)
      );
      return grantRecord();
    },
    async selectGrantFidelity(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError(
          "Only the private source owner may select this fidelity"
        );
      }
      if (input.expectedGrantVersion !== grantVersion) {
        throw new SharedMemoryConflictError(
          "Private optimistic state and policy detail"
        );
      }
      maximumFidelity = input.maximumFidelity;
      includeCuratedMemory = input.includeCuratedMemory;
      cumulativeMaterializations.push(
        materializedLayers(maximumFidelity, includeCuratedMemory)
      );
      grantVersion += 1;
      return grantRecord();
    },
    async createShareBundle(actor, input) {
      const consent = await repository.createSourceOwnerConsent(
        actor,
        input.consent
      );
      const grant = await repository.createShareGrant(actor, input.grant);
      return { consent, grant };
    },
    async changeFidelityBundle(actor, input) {
      const consent = await repository.createSourceOwnerConsent(
        actor,
        input.consent
      );
      const grant = await repository.selectGrantFidelity(actor, input.fidelity);
      return { consent, grant };
    },
    async revokeShareGrant(actor, input) {
      repositoryCalls += 1;
      if (actor.userId !== ids.alice || input.shareGrantId !== ids.grant) {
        throw new SharedMemoryAuthorizationError("private grant detail");
      }
      if (input.expectedGrantVersion !== grantVersion) {
        throw new SharedMemoryConflictError("private grant version detail");
      }
      revoked = true;
      grantVersion += 1;
      return grantRecord();
    },
    async materializeGrantRepresentation(actor, input) {
      repositoryCalls += 1;
      if (
        actor.userId !== ids.alice ||
        (input.preview.previewId !== ids.preview &&
          input.preview.previewId !== ids.lcmPreview) ||
        input.preview.previewHash !== hash
      ) {
        throw new SharedMemoryAuthorizationError("private owner detail");
      }
      return {
        ...representationRecord(
          input.preview.previewId === ids.lcmPreview
            ? "lcm_leaves"
            : "memory_events"
        )
      };
    },
    async advanceContinuousGrantRepresentations() {
      return { advanced: 0 };
    },
    async removeSharingRuleMember() {
      throw new Error("Unexpected membership removal in this route fixture");
    },
    async reconcileCuratedGrantRepresentations() {
      return { rematerialized: 0, invalidated: 0 };
    },
    async listPendingSharedMemorySemanticItems() {
      return [];
    },
    async getNextSharedMemorySemanticEmbeddingRetryAt() {
      return null;
    },
    async storeSharedMemorySemanticEmbedding() {
      return false;
    },
    async reusePersonalSharedMemorySemanticEmbedding() {
      return false;
    },
    async markSharedMemorySemanticEmbeddingFailed() {},
    async authorizeSharedMemorySemanticRecall() {},
    async freezeSharedMemorySemanticRecallBoundary(_actor, input) {
      return {
        teamId: ids.teamA,
        teamVersion: 1,
        teamWorkspaceId: input.teamWorkspaceId,
        workspaceVersion: 1,
        membershipVersion: 1,
        workspaceAccessVersion: 1,
        userRowVersion: "42",
        shareGrantIds: [ids.grant]
      };
    },
    async searchAuthorizedSharedMemorySemanticItems() {
      return [];
    },
    async scanAuthorizedSharedMemorySemanticItems() {
      return [];
    },
    async expandAuthorizedSharedMemorySemanticItem() {
      return null;
    },
    async listWorkspaceGrants(actor, input) {
      repositoryCalls += 1;
      lastListInput = input;
      if (actor.userId !== ids.alice && actor.userId !== ids.bob) {
        throw new SharedMemoryAuthorizationError("private workspace detail");
      }
      const entry = {
        shareGrantId: ids.grant,
        title: "Shared Memory",
        logicalMemoryId: ids.logicalMemory,
        ownerUserId: ids.alice,
        ownerDisplayName: "Alice",
        maximumFidelity,
        includeCuratedMemory,
        sourceCapabilities: capturedSourceCapabilities,
        activationRepresentation: maximumFidelity,
        activeRepresentation: maximumFidelity,
        representationState: "available" as const,
        representationSourceRevision: 1,
        representationUpdatedAt: iso,
        freshness: "fresh" as const,
        lifecycle: "active" as const,
        createdAt: iso,
        updatedAt: iso,
        companionScope,
        content: { text: "must-not-leak" },
        remoteReplicaId: ids.remoteReplica,
        creatorAuthority: `browser_session:${ids.sessionAuthority}`,
        ciphertext: "encrypted-content-must-not-leak"
      };
      const all = revoked ? [] : [entry];
      return {
        entries: all.slice(input.offset, input.offset + input.limit),
        limit: input.limit,
        offset: input.offset,
        hasMore: all.length > input.offset + input.limit
      };
    },
    async listOwnerGrants(actor, input) {
      repositoryCalls += 1;
      lastOwnerListInput = input;
      if (actor.userId !== ids.alice) {
        throw new SharedMemoryAuthorizationError("private owner detail");
      }
      return {
        entries: [grantRecord()].slice(
          input.offset,
          input.offset + input.limit
        ),
        limit: input.limit,
        offset: input.offset,
        hasMore: input.offset + input.limit < 1
      };
    },
    async readGrantRepresentation(actor, input) {
      repositoryCalls += 1;
      if (
        (actor.userId !== ids.alice && actor.userId !== ids.bob) ||
        input.shareGrantId !== ids.grant ||
        revoked ||
        !sharedMemoryCeilingAuthorizes(
          maximumFidelity,
          input.representation,
          includeCuratedMemory
        )
      ) {
        throw new SharedMemoryAuthorizationError(
          "Private Team, Workspace, and lifecycle detail"
        );
      }
      return readResult(input.representation, input.page);
    }
  };

  const sourceGrantRecord = (input: {
    mutationId: string;
    mode?: "snapshot" | "continuous";
    creatorAuthority?: string;
    reasonCode?: string;
  }): TeamConversationSourceGrantRecord => ({
    id: randomUUID(),
    shareGrantId: ids.grant,
    artifactId: ids.sourceArtifact,
    logicalSourceId: randomUUID(),
    sourceGenerationId: randomUUID(),
    ownerUserId: ids.alice,
    sessionId: ids.sourceSession,
    teamId: ids.teamA,
    teamWorkspaceId: ids.workspaceA,
    mode: input.mode ?? "continuous",
    maximumSegmentIndex: input.mode === "snapshot" ? 4 : null,
    maximumSourceOffset: input.mode === "snapshot" ? 4096 : null,
    version: sourceGrantVersion,
    lifecycle: sourceGrantLifecycle,
    mutationId: input.mutationId,
    grantedByUserId: ids.alice,
    creatorAuthority: input.creatorAuthority ?? "browser_session:test",
    createdAt: iso,
    updatedAt: iso,
    revokedAt: sourceGrantLifecycle === "revoked" ? iso : null,
    revokedByUserId: sourceGrantLifecycle === "revoked" ? ids.alice : null,
    revocationReason:
      sourceGrantLifecycle === "revoked"
        ? (input.reasonCode ?? "owner_revoked")
        : null
  });
  const sourceRepository = {
    async putTeamConversationSourceGrant(
      actor: { userId: string },
      input: Parameters<
        TeamConversationSourceRepository["putTeamConversationSourceGrant"]
      >[1]
    ) {
      repositoryCalls += 1;
      if (
        actor.userId !== ids.alice ||
        input.shareGrantId !== ids.grant ||
        input.teamId !== ids.teamA ||
        input.expectedVersion !== sourceGrantVersion
      ) {
        throw new SharedMemoryAuthorizationError("private source detail");
      }
      sourceGrantVersion += 1;
      sourceGrantLifecycle = "active";
      return sourceGrantRecord(input);
    },
    async revokeTeamConversationSourceGrant(
      actor: { userId: string },
      input: Parameters<
        TeamConversationSourceRepository["revokeTeamConversationSourceGrant"]
      >[1]
    ) {
      repositoryCalls += 1;
      if (
        actor.userId !== ids.alice ||
        input.shareGrantId !== ids.grant ||
        input.teamId !== ids.teamA ||
        input.expectedVersion !== sourceGrantVersion
      ) {
        throw new SharedMemoryAuthorizationError("private source detail");
      }
      sourceGrantVersion += 1;
      sourceGrantLifecycle = "revoked";
      return sourceGrantRecord(input);
    }
  } as TeamConversationSourceRepository;

  return {
    ids,
    users,
    repository,
    sourceRepository,
    get repositoryCalls() {
      return repositoryCalls;
    },
    get lastListInput() {
      return lastListInput;
    },
    get lastOwnerListInput() {
      return lastOwnerListInput;
    },
    get browserAuthorityReferenceIds() {
      return browserAuthorityReferenceIds;
    },
    get personalNoteUpload() {
      return personalNoteUpload;
    },
    get continuousNoteAdvancement() {
      return continuousNoteAdvancement;
    },
    get cumulativeMaterializations() {
      return cumulativeMaterializations;
    },
    restoreMaximumFidelity() {
      maximumFidelity = "memory_events";
    }
  };
};

const buildTestServer = async (
  fixture: ReturnType<typeof createFixture>,
  options: {
    sessionCreatedAt?: Date;
    replayReceipts?: boolean;
    reportDiagnostic?: SharedMemoryRouteContext["reportDiagnostic"];
    signAntigravityClosure?: SharedMemoryRouteContext["signAntigravityClosure"];
  } = {}
) => {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  app.setErrorHandler((error, _request, reply) => {
    const candidate =
      typeof error === "object" && error !== null && "statusCode" in error
        ? error.statusCode
        : undefined;
    const statusCode =
      error instanceof z.ZodError
        ? 400
        : typeof candidate === "number"
          ? candidate
          : 500;
    reply.status(statusCode).send({
      error:
        error instanceof z.ZodError
          ? "Invalid request payload"
          : error instanceof Error
            ? error.message
            : String(error)
    });
  });

  const sessionUser = async (request: FastifyRequest): Promise<UserRecord> => {
    const user = fixture.users.get(request.cookies.cm_session ?? "");
    if (!user) {
      throw Object.assign(new Error("Session cookie required"), {
        statusCode: 401
      });
    }
    return user;
  };

  const fixtureDeviceIds = new Map<
    string,
    { id: string; instanceId: string; upstreamBackendId: string }
  >();
  const deviceContext = async (
    request: FastifyRequest
  ): Promise<DeviceCredentialAuthContext> => {
    const authorization = request.headers.authorization;
    const match =
      /^Koed-Device (reader|share|owner-share|owner-publisher):secret$/.exec(
        authorization ?? ""
      );
    if (!match) {
      throw Object.assign(new Error("Device credential required"), {
        statusCode: 401
      });
    }
    const credentialKeyId = match[1]!;
    const stored = fixtureDeviceIds.get(credentialKeyId) ?? {
      id: randomUUID(),
      instanceId: randomUUID(),
      upstreamBackendId: randomUUID()
    };
    fixtureDeviceIds.set(credentialKeyId, stored);
    const operationFamilies =
      credentialKeyId === "reader"
        ? ["team_workspace_read", "team_chat_read"]
        : credentialKeyId === "owner-publisher"
          ? ["share_grant_management", "sync"]
          : ["share_grant_management"];
    const ownerUserId =
      credentialKeyId === "owner-share" || credentialKeyId === "owner-publisher"
        ? fixture.ids.alice
        : fixture.ids.bob;
    return {
      user: fixture.users.get(ownerUserId)!,
      credential: {
        id: stored.id,
        ownerUserId,
        enrollmentChallengeId: null,
        credentialKeyId,
        upstreamBackendId: stored.upstreamBackendId,
        deviceInstanceId: stored.instanceId,
        lineageId: randomUUID(),
        deviceLabel: null,
        credentialVersion: 1,
        verifierKind: "secret_hash",
        operationFamilies,
        metadata: {},
        createdAt: iso,
        updatedAt: iso,
        lastUsedAt: null,
        lastValidatedAt: iso,
        expiresAt: null,
        revokedAt: null,
        revokedByUserId: null,
        revocationReason: null
      }
    };
  };

  const authenticateSessionOrDeviceCredential: SharedMemoryRouteContext["authenticateSessionOrDeviceCredential"] =
    async (request, operationFamily, options = {}) => {
      if (/^Bearer(?:\s|$)/i.test(request.headers.authorization ?? "")) {
        throw Object.assign(
          new Error(options.apiTokenError ?? "Scoped credential required"),
          { statusCode: 403 }
        );
      }
      if (/^Koed-Device(?:\s|$)/i.test(request.headers.authorization ?? "")) {
        const context = await deviceContext(request);
        if (!context.credential.operationFamilies.includes(operationFamily)) {
          throw Object.assign(new Error("Device scope denied"), {
            statusCode: 403
          });
        }
        return context.user;
      }
      return sessionUser(request);
    };

  const noRateLimit = async () => {};
  const executionReceipts = new Map<
    string,
    { statusCode: number; body: unknown }
  >();
  const highRiskRepository = {
    async executeActionGrant(
      input: Parameters<HighRiskActionRepository["executeActionGrant"]>[0]
    ) {
      if (input.actionGrant !== "hrg_test_shared_memory_secret") return null;
      const key = JSON.stringify([
        input.ownerUserId,
        input.deviceCredentialId,
        input.upstreamBackendId,
        input.operationFamily,
        input.action,
        input.teamId,
        input.targetId,
        input.scopeHash,
        input.requestHash
      ]);
      const prior = options.replayReceipts ? executionReceipts.get(key) : null;
      if (prior) return { ...prior, replayed: true };
      const receipt = await input.execute({
        sharedMemory: fixture.repository,
        teamConversationSource: fixture.sourceRepository
      } as never);
      if (receipt && options.replayReceipts)
        executionReceipts.set(key, receipt);
      return receipt ? { ...receipt, replayed: false } : null;
    }
  } as unknown as Pick<HighRiskActionRepository, "executeActionGrant">;
  const companionThreadId = randomUUID();
  const collaborationRepository = {
    async getAuthorizedSnapshot() {
      return {
        scope: "team",
        personalOwnerUserId: null,
        teamId: fixture.ids.teamA,
        highWaterCursor: 1,
        threads: [
          {
            id: companionThreadId,
            logicalId: randomUUID(),
            scope: "team",
            kind: "shared_session_discussion",
            personalOwnerUserId: null,
            teamId: fixture.ids.teamA,
            teamWorkspaceId: fixture.ids.workspaceA,
            sharedLogicalMemoryId: fixture.ids.logicalMemory,
            shareGrantId: fixture.ids.grant,
            systemKey: null,
            name: "Shared discussion",
            topic: null,
            createdByUserId: fixture.ids.alice,
            version: 1,
            lifecycle: "active",
            latestSequence: 1,
            lastReadMessageId: null,
            lastReadSequence: 0,
            unreadCount: 1,
            participants: [],
            createdAt: iso,
            updatedAt: iso,
            lastActivityAt: iso,
            archivedAt: null
          }
        ]
      };
    },
    async listMessages() {
      return {
        messages: [
          {
            id: randomUUID(),
            threadId: companionThreadId,
            threadSequence: 1,
            scope: "team",
            personalOwnerUserId: null,
            teamId: fixture.ids.teamA,
            teamWorkspaceId: fixture.ids.workspaceA,
            senderKind: "user",
            senderPrincipalId: `user:${fixture.ids.alice}`,
            senderUserId: fixture.ids.alice,
            senderDisplayName: "Alice",
            bodyText: "Review the shared source.",
            metadata: {},
            provenance: { kind: "user_authored", id: randomUUID() },
            createdAt: iso,
            updatedAt: iso
          }
        ],
        hasMore: false,
        nextBeforeSequence: null,
        nextAfterSequence: null
      };
    }
  } as unknown as CollaborationRepository;
  registerSharedMemoryRoutes(app, {
    requireSharedMemoryRepository: () => fixture.repository,
    requireTeamConversationSourceRepository: () => fixture.sourceRepository,
    signAntigravityClosure: options.signAntigravityClosure,
    requireCollaborationRepository: () => collaborationRepository,
    requireHighRiskRepository: () => highRiskRepository,
    authenticateSession: sessionUser,
    authenticateSessionContext: async (request) => ({
      sessionId: fixture.ids.sessionAuthority,
      createdAt: options.sessionCreatedAt ?? new Date(),
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      user: await sessionUser(request)
    }),
    authenticateDeviceCredential: deviceContext,
    authenticateSessionOrDeviceCredential,
    readRateLimit: noRateLimit,
    writeRateLimit: noRateLimit,
    reportDiagnostic: options.reportDiagnostic
  });
  return app;
};

const sessionHeaders = (userId: string) => ({
  cookie: `cm_session=${userId}`
});

const authority = () => ({
  action: SHARED_MEMORY_AUTHORITY,
  source: "browser_session" as const
});

const capturedIntent = (
  fixture: ReturnType<typeof createFixture>,
  activationRepresentation:
    | "memory_events"
    | "lcm_leaves"
    | "lcm_rollups"
    | "curated_assertions" = "memory_events",
  mode: "snapshot" | "continuous" = "continuous"
) => ({
  source: {
    kind: "captured_session" as const,
    sessionId: fixture.ids.sourceSession,
    logicalMemoryId: fixture.ids.logicalMemory
  },
  sourceCapabilities: [
    "lcm_rollups" as const,
    "lcm_leaves" as const,
    "memory_events" as const,
    "curated_assertions" as const
  ],
  activationRepresentation,
  mode
});

const sourceItem = (ids: ReturnType<typeof createFixture>["ids"]) => ({
  itemType: "user_message" as const,
  schemaVersion: 1 as const,
  sourceId: ids.source,
  sourceLogicalMemoryId: ids.logicalMemory,
  sourceRevision: 1,
  occurredAt: iso,
  content: { text: "shareable source" }
});

const binding = () => ({
  sourceRevision: 1,
  sourceHash: hash,
  fidelityPolicyRevision: 1,
  fidelityPolicyHash: hash,
  contentPolicyVersion: 1,
  contentPolicyHash: hash,
  classifierVersion: 1,
  classifierHash: hash
});

const fidelityBody = (fixture: ReturnType<typeof createFixture>) => ({
  ...capturedIntent(fixture, "memory_events", "continuous"),
  mutationId: randomUUID(),
  logicalMemoryId: fixture.ids.logicalMemory,
  teamId: fixture.ids.teamA,
  teamWorkspaceId: fixture.ids.workspaceA,
  consentId: fixture.ids.consent,
  maximumFidelity: "memory_events" as const,
  includeCuratedMemory: false,
  expectedGrantVersion: 1,
  preview: { previewId: fixture.ids.preview, previewHash: hash },
  previewRevision: 1,
  expiresAt: null,
  authority: authority()
});

const scopedGrantUrl = (fixture: ReturnType<typeof createFixture>) =>
  `/v1/shared-memory/teams/${fixture.ids.teamA}/workspaces/${fixture.ids.workspaceA}/share-grants/${fixture.ids.grant}`;

const workspaceGrantIndexUrl = (fixture: ReturnType<typeof createFixture>) =>
  `/v1/shared-memory/teams/${fixture.ids.teamA}/workspaces/${fixture.ids.workspaceA}/share-grants`;

const ownerGrantIndexUrl = (fixture: ReturnType<typeof createFixture>) =>
  `/v1/shared-memory/logical-memories/${fixture.ids.logicalMemory}/share-grants`;

describe("Shared Memory HTTP routes", () => {
  it("binds publisher transfer review and execution to the receiving device", async () => {
    const fixture = createFixture(),
      ruleId = randomUUID();
    const reviewLookup = vi.fn<
      SharedMemoryRepository["getSharingRulePublisherTakeoverReview"]
    >(async (_actor, input) =>
      publisherTakeoverReviewFixture({
        ruleId: input.ruleId,
        teamId: input.teamId,
        teamWorkspaceId: input.teamWorkspaceId,
        receivingCredentialId: input.receivingCredentialId
      })
    );
    fixture.repository.getSharingRulePublisherTakeoverReview = reviewLookup;
    const transfer = vi.fn<
      SharedMemoryRepository["takeOverSharingRulePublisher"]
    >(async (_actor, input) => ({
      mutationId: input.mutationId,
      ruleId,
      state: input.review.state,
      authorityVersion: input.review.expectedAuthorityVersion + 1,
      publisherFence: input.review.publisherFence + 1,
      previousPublisherCredentialId: input.review.currentPublisher.credentialId,
      publisherCredentialId: input.receivingCredentialId,
      catchUpState: "queued",
      approvedAt: new Date().toISOString()
    }));
    fixture.repository.takeOverSharingRulePublisher = transfer;
    const app = await buildTestServer(fixture, { replayReceipts: true }),
      headers = { authorization: "Koed-Device owner-publisher:secret" };
    const original = publisherTakeoverReviewFixture({
      ruleId,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      receivingCredentialId: randomUUID()
    });
    const { ruleId: ignoredRuleId, ...input } =
      sharingRulePublisherTakeoverReviewInputSchema.strip().parse(original);
    expect(ignoredRuleId).toBe(ruleId);
    const response = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/sharing-rules/${ruleId}/publisher-review`,
      headers,
      payload: input
    });
    expect(response.statusCode).toBe(200);
    const review = sharingRulePublisherTakeoverReviewSchema.parse(
      (jsonBody(response) as { review: unknown }).review
    );
    const binding = sharedMemoryPublisherTakeoverActionGrantBinding({
      mutationId: randomUUID(),
      review,
      referenceId: randomUUID()
    });
    const probe = await app.inject({
      method: "POST",
      url: `${binding.path}/receipt`,
      headers: {
        ...headers,
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      },
      payload: binding.body
    });
    expect(probe.statusCode).toBe(200);
    expect(jsonBody(probe)).toEqual({
      publisherTransfer: null,
      receiptPending: true
    });
    expect(transfer).not.toHaveBeenCalled();
    const unavailable = await app.inject({
      method: "POST",
      url: `${binding.path}/receipt`,
      headers: {
        ...headers,
        "x-koed-action-grant": "hrg_unissued_receipt_probe_secret"
      },
      payload: binding.body
    });
    expect(unavailable.statusCode).toBe(200);
    expect(jsonBody(unavailable)).toEqual({
      publisherTransfer: null,
      receiptPending: false
    });
    expect(transfer).not.toHaveBeenCalled();
    const accepted = await app.inject({
      method: "POST",
      url: binding.path,
      headers: {
        ...headers,
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      },
      payload: binding.body
    });
    expect(accepted.statusCode).toBe(200);
    expect(transfer).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      expect.objectContaining({
        receivingCredentialId: review.receivingPublisher.credentialId,
        review
      })
    );
    const replay = await app.inject({
      method: "POST",
      url: `${binding.path}/receipt`,
      headers: {
        ...headers,
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      },
      payload: binding.body
    });
    expect(replay.statusCode).toBe(200);
    expect(jsonBody(replay)).toEqual(jsonBody(accepted));
    expect(transfer).toHaveBeenCalledTimes(1);
    for (const denied of [
      sessionHeaders(fixture.ids.alice),
      { authorization: "Bearer personal-token" },
      { authorization: "Koed-Device owner-share:secret" }
    ]) {
      expect([401, 403]).toContain(
        (
          await app.inject({
            method: "POST",
            url: `/v1/shared-memory/sharing-rules/${ruleId}/publisher-review`,
            headers: denied,
            payload: input
          })
        ).statusCode
      );
      expect([401, 403]).toContain(
        (
          await app.inject({
            method: "POST",
            url: binding.path,
            headers: {
              ...denied,
              "x-koed-action-grant": "hrg_test_shared_memory_secret"
            },
            payload: binding.body
          })
        ).statusCode
      );
    }
    const spoofed = {
      ...binding.body,
      review: {
        ...review,
        receivingPublisher: {
          ...review.receivingPublisher,
          credentialId: randomUUID()
        }
      }
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: binding.path,
          headers: {
            ...headers,
            "x-koed-action-grant": "hrg_test_shared_memory_secret"
          },
          payload: spoofed
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: binding.path,
          headers,
          payload: binding.body
        })
      ).statusCode
    ).toBe(403);
    expect(transfer).toHaveBeenCalledTimes(1);
    await app.close();
  });
  it("bounds existing member discovery to the authenticated publisher and exact rule fence", async () => {
    const fixture = createFixture(),
      ruleId = randomUUID();
    const request = { expectedAuthorityVersion: 2, publisherFence: 3 };
    const member = {
      membershipId: randomUUID(),
      logicalMemoryId: fixture.ids.logicalMemory,
      membershipVersion: 4,
      state: "present" as const,
      portableSourceHash: "a".repeat(64)
    };
    const page = {
      ruleId,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      authorityVersion: 2,
      publisherFence: 3,
      selectorBindingHash: "b".repeat(64),
      entries: [member],
      nextAfterMembershipId: member.membershipId
    };
    const list = vi
      .fn<SharedMemoryRepository["listRepositorySharingRuleMemberInventory"]>()
      .mockResolvedValue(page);
    fixture.repository.listRepositorySharingRuleMemberInventory = list;
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/repository-rules/${ruleId}/members/inventory`;
    const headers = { authorization: "Koed-Device owner-publisher:secret" };
    expect(
      jsonBody(
        await app.inject({ method: "POST", url, headers, payload: request })
      )
    ).toEqual({ inventory: page });
    expect(list).toHaveBeenLastCalledWith(
      { userId: fixture.ids.alice },
      {
        ...request,
        ruleId,
        publisherCredentialId: expect.any(String)
      }
    );
    list.mockResolvedValueOnce({
      ...page,
      entries: [],
      nextAfterMembershipId: null
    });
    expect(
      jsonBody(
        await app.inject({
          method: "POST",
          url,
          headers,
          payload: { ...request, afterMembershipId: member.membershipId }
        })
      )
    ).toEqual({
      inventory: { ...page, entries: [], nextAfterMembershipId: null }
    });
    for (const denied of [
      { authorization: "Bearer personal-token" },
      { authorization: "Koed-Device owner-share:secret" },
      sessionHeaders(fixture.ids.alice)
    ])
      expect([401, 403]).toContain(
        (
          await app.inject({
            method: "POST",
            url,
            headers: denied,
            payload: request
          })
        ).statusCode
      );
    for (const payload of [
      { ...request, publisherCredentialId: randomUUID() },
      { ...request, expectedAuthorityVersion: 0 },
      { ...request, afterMembershipId: "local-session" },
      { ...request, limit: 1000 }
    ])
      expect(
        (await app.inject({ method: "POST", url, headers, payload })).statusCode
      ).toBe(400);
    expect(list).toHaveBeenCalledTimes(2);
    list.mockRejectedValueOnce(
      new SharedMemoryAuthorizationError("private member origin")
    );
    const denied = await app.inject({
      method: "POST",
      url,
      headers,
      payload: request
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain("private member origin");
    await app.close();
  });
  it("resolves portable origins only for the authenticated current publisher", async () => {
    const fixture = createFixture(),
      ruleId = randomUUID();
    const sourceIdentity = {
      originatingDeploymentId: "private-origin-deployment",
      originatingDeviceId: "private-origin-device",
      logicalSessionId: randomUUID()
    };
    const resolve = vi
      .fn<SharedMemoryRepository["resolveRepositorySharingRuleSource"]>()
      .mockResolvedValue({ logicalMemoryId: fixture.ids.logicalMemory });
    fixture.repository.resolveRepositorySharingRuleSource = resolve;
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/repository-rules/${ruleId}/members/resolve`;
    const headers = { authorization: "Koed-Device owner-publisher:secret" };
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers,
          payload: { sourceIdentity }
        })
      ).statusCode
    ).toBe(200);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      { ruleId, sourceIdentity, publisherCredentialId: expect.any(String) }
    );
    for (const denied of [
      { authorization: "Bearer personal-token" },
      { authorization: "Koed-Device owner-share:secret" },
      sessionHeaders(fixture.ids.alice)
    ]) {
      expect([401, 403]).toContain(
        (
          await app.inject({
            method: "POST",
            url,
            headers: denied,
            payload: { sourceIdentity }
          })
        ).statusCode
      );
    }
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers,
          payload: { sourceIdentity, publisherCredentialId: randomUUID() }
        })
      ).statusCode
    ).toBe(400);
    expect(resolve).toHaveBeenCalledTimes(1);
    resolve.mockResolvedValueOnce({ logicalMemoryId: null });
    expect(
      jsonBody(
        await app.inject({
          method: "POST",
          url,
          headers,
          payload: { sourceIdentity }
        })
      )
    ).toEqual({ logicalMemoryId: null });
    resolve.mockRejectedValueOnce(
      new SharedMemoryAuthorizationError("private source mapping")
    );
    const denied = await app.inject({
      method: "POST",
      url,
      headers,
      payload: { sourceIdentity }
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain("private source mapping");
    await app.close();
  });
  it("lists owner Folder rules without exposing paths or accepting Personal API Tokens", async () => {
    const fixture = createFixture();
    const selector = { kind: "folder" as const, key: "f".repeat(64) };
    const page = {
      rules: [
        {
          ruleId: randomUUID(),
          selector,
          state: "active" as const,
          team: { id: fixture.ids.teamA, name: "Team" },
          workspace: { id: fixture.ids.workspaceA, name: "Workspace" },
          maximumFidelity: "lcm_rollups" as const,
          includeCuratedMemory: false,
          authorityVersion: 1,
          publisherFence: 1,
          publisherAvailable: true
        }
      ],
      nextCursor: null
    };
    const list = vi
      .fn<SharedMemoryRepository["listOwnedRepositorySharingRules"]>()
      .mockResolvedValue(page);
    fixture.repository.listOwnedRepositorySharingRules = list;
    const app = await buildTestServer(fixture);
    const payload = { selector, afterRuleId: null, limit: 50 };
    for (const headers of [
      sessionHeaders(fixture.ids.alice),
      { authorization: "Koed-Device owner-share:secret" }
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/shared-memory/repository-rules/owned",
        headers,
        payload
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ page });
    }
    expect(list).toHaveBeenCalledWith({ userId: fixture.ids.alice }, payload);
    const before = list.mock.calls.length;
    for (const headers of [
      { authorization: "Bearer personal-token" },
      { authorization: "Koed-Device reader:secret" }
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/shared-memory/repository-rules/owned",
        headers,
        payload
      });
      expect([401, 403]).toContain(response.statusCode);
    }
    const smuggled = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/repository-rules/owned",
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        ...payload,
        selector: { ...selector, path: "/private/exact-folder" }
      }
    });
    expect(smuggled.statusCode).toBe(400);
    expect(list).toHaveBeenCalledTimes(before);
    await app.close();
  });
  it("binds bounded member inspection, context refresh and removal to publisher and path identity", async () => {
    const fixture = createFixture();
    const ruleId = randomUUID(),
      membershipId = randomUUID();
    const membership = {
      id: membershipId,
      version: 2,
      state: "present" as const,
      selectionSnapshotVersion: randomUUID(),
      sourceContextHash: hash,
      gitContextVersion: 1,
      folderContextVersion: 1,
      pendingShare: null
    };
    const members = {
      ruleId,
      state: "paused" as const,
      authorityVersion: 4,
      publisherFence: 2,
      selectorBindingHash: hash,
      effectivePrivacyPolicyHash: hash,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      maximumFidelity: "memory_events" as const,
      includeCuratedMemory: false,
      entries: [
        {
          logicalMemoryId: fixture.ids.logicalMemory,
          workspaceExcluded: false,
          grant: {
            id: fixture.ids.grant,
            logicalGrantId: randomUUID(),
            version: 5,
            lifecycle: "active"
          },
          member: membership
        }
      ]
    };
    const inspect = vi
      .fn<SharedMemoryRepository["inspectRepositorySharingRuleMembers"]>()
      .mockResolvedValue(members);
    const refresh = vi
      .fn<SharedMemoryRepository["refreshRepositorySharingRuleMemberContext"]>()
      .mockResolvedValue({
        ruleId,
        membershipId,
        membershipVersion: 3,
        authorityVersion: 4
      });
    const remove = vi
      .fn<SharedMemoryRepository["removeSharingRuleMember"]>()
      .mockResolvedValue({
        ruleId,
        membershipId,
        membershipVersion: 4,
        authorityVersion: 5,
        state: "removed",
        shareGrantId: fixture.ids.grant
      });
    fixture.repository.inspectRepositorySharingRuleMembers = inspect;
    fixture.repository.refreshRepositorySharingRuleMemberContext = refresh;
    fixture.repository.removeSharingRuleMember = remove;
    const app = await buildTestServer(fixture);
    const headers = { authorization: "Koed-Device owner-publisher:secret" };
    const base = `/v1/shared-memory/repository-rules/${ruleId}/members`;
    const inspection = { logicalMemoryIds: [fixture.ids.logicalMemory] };
    const response = await app.inject({
      method: "POST",
      url: `${base}/inspect`,
      headers,
      payload: inspection
    });
    expect(response.statusCode).toBe(200);
    expect(jsonBody(response)).toEqual({ members });
    expect(inspect).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      { ...inspection, ruleId, publisherCredentialId: expect.any(String) }
    );
    const oversized = await app.inject({
      method: "POST",
      url: `${base}/inspect`,
      headers,
      payload: {
        logicalMemoryIds: Array.from({ length: 101 }, () => randomUUID())
      }
    });
    expect(oversized.statusCode).toBe(400);
    expect(inspect).toHaveBeenCalledTimes(1);
    const context = {
      mutationId: randomUUID(),
      selectionSnapshotVersion: randomUUID(),
      sourceContextHash: hash,
      gitContextVersion: 2,
      folderContextVersion: 1,
      selectorBindingHash: hash,
      expectedAuthorityVersion: 4,
      expectedMembershipVersion: 2,
      publisherFence: 2
    };
    const updated = await app.inject({
      method: "POST",
      url: `${base}/${membershipId}/context`,
      headers,
      payload: context
    });
    expect(updated.statusCode).toBe(200);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      {
        ...context,
        ruleId,
        membershipId,
        publisherCredentialId: expect.any(String)
      }
    );
    const removal = {
      mutationId: randomUUID(),
      selectionSnapshotVersion: context.selectionSnapshotVersion,
      sourceContextHash: hash,
      expectedAuthorityVersion: 4,
      expectedMembershipVersion: 3,
      publisherFence: 2
    };
    const removed = await app.inject({
      method: "POST",
      url: `${base}/${membershipId}/remove`,
      headers,
      payload: removal
    });
    expect(removed.statusCode).toBe(200);
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      {
        ...removal,
        ruleId,
        membershipId,
        publisherCredentialId: expect.any(String)
      }
    );
    const spoofed = await app.inject({
      method: "POST",
      url: `${base}/${membershipId}/remove`,
      headers,
      payload: { ...removal, membershipId: randomUUID() }
    });
    expect(spoofed.statusCode).toBe(400);
    for (const unauthorized of [
      sessionHeaders(fixture.ids.alice),
      { authorization: "Bearer personal-token" },
      { authorization: "Koed-Device owner-share:secret" }
    ]) {
      const denied = await app.inject({
        method: "POST",
        url: `${base}/inspect`,
        headers: unauthorized,
        payload: inspection
      });
      expect([401, 403]).toContain(denied.statusCode);
    }
    expect(inspect).toHaveBeenCalledTimes(1);
    await app.close();
  });
  it("settles only an exact member mutation for the authenticated publisher", async () => {
    const fixture = createFixture(),
      ruleId = randomUUID(),
      membershipId = randomUUID();
    const input = {
      mutationId: randomUUID(),
      kind: "admit" as const,
      logicalMemoryId: fixture.ids.logicalMemory,
      membershipId,
      requestHash: "a".repeat(64)
    };
    const settlement = { ...input, ruleId, state: "canceled" as const };
    const cancel = vi
      .fn<SharedMemoryRepository["cancelRepositorySharingRuleMutation"]>()
      .mockResolvedValue(settlement);
    fixture.repository.cancelRepositorySharingRuleMutation = cancel;
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/repository-rules/${ruleId}/members/cancel-mutation`;
    const headers = { authorization: "Koed-Device owner-publisher:secret" };
    const response = await app.inject({
      method: "POST",
      url,
      headers,
      payload: input
    });
    expect(response.statusCode).toBe(200);
    expect(jsonBody(response)).toEqual({ settlement });
    expect(cancel).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      { ...input, ruleId, publisherCredentialId: expect.any(String) }
    );
    for (const unauthorized of [
      sessionHeaders(fixture.ids.alice),
      { authorization: "Bearer personal-token" },
      { authorization: "Koed-Device owner-share:secret" }
    ]) {
      const denied = await app.inject({
        method: "POST",
        url,
        headers: unauthorized,
        payload: input
      });
      expect([401, 403]).toContain(denied.statusCode);
    }
    const spoofed = await app.inject({
      method: "POST",
      url,
      headers,
      payload: { ...input, publisherCredentialId: randomUUID() }
    });
    expect(spoofed.statusCode).toBe(400);
    expect(cancel).toHaveBeenCalledTimes(1);
    await app.close();
  });
  it("admits a source only through the authenticated rule publisher and returns a bounded acceptance receipt", async () => {
    const fixture = createFixture();
    const ruleId = randomUUID();
    const receipt = {
      pendingShareId: randomUUID(),
      membershipId: randomUUID(),
      membershipVersion: 1,
      authorityVersion: 2,
      publisherFence: 3,
      sourceRevision: 4
    };
    const admit = vi
      .fn<SharedMemoryRepository["createPendingRepositoryRuleMember"]>()
      .mockResolvedValue(receipt);
    fixture.repository.createPendingRepositoryRuleMember = admit;
    const app = await buildTestServer(fixture);
    const input = {
      ...capturedIntent(fixture, "memory_events", "continuous"),
      mutationId: randomUUID(),
      logicalGrantId: randomUUID(),
      consentId: randomUUID(),
      logicalMemoryId: fixture.ids.logicalMemory,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      preview: { previewId: randomUUID(), previewHash: hash },
      previewRevision: 1,
      maximumFidelity: "memory_events",
      includeCuratedMemory: false,
      expiresAt: null,
      membership: {
        selectionSnapshotVersion: randomUUID(),
        sourceContextHash: hash,
        selectorBindingHash: hash,
        gitContextVersion: 1,
        folderContextVersion: 1,
        expectedAuthorityVersion: 2,
        expectedMembershipVersion: 0,
        expectedGrantVersion: null,
        publisherFence: 3
      }
    };
    const url = `/v1/shared-memory/repository-rules/${ruleId}/members`;
    // Ongoing authority is proved by the current stored rule. This route does
    // not consume a fresh one-use source-sharing Action Grant.
    const accepted = await app.inject({
      method: "POST",
      url,
      headers: { authorization: "Koed-Device owner-publisher:secret" },
      payload: input
    });
    expect(accepted.statusCode).toBe(202);
    expect(jsonBody(accepted)).toEqual({ admission: receipt });
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      {
        ...input,
        expectedGrantVersion: null,
        publisherCredentialId: expect.any(String),
        membership: { ...input.membership, ruleId }
      }
    );
    for (const headers of [
      sessionHeaders(fixture.ids.alice),
      { authorization: "Koed-Device owner-share:secret" },
      { authorization: "Bearer personal-token" }
    ]) {
      const denied = await app.inject({
        method: "POST",
        url,
        headers,
        payload: input
      });
      expect([401, 403]).toContain(denied.statusCode);
    }
    const spoofed = await app.inject({
      method: "POST",
      url,
      headers: { authorization: "Koed-Device owner-publisher:secret" },
      payload: { ...input, publisherCredentialId: randomUUID() }
    });
    expect(spoofed.statusCode).toBe(400);
    expect(admit).toHaveBeenCalledTimes(1);
    admit.mockRejectedValueOnce(
      new SharedMemoryAuthorizationError("private publisher binding detail")
    );
    const stale = await app.inject({
      method: "POST",
      url,
      headers: { authorization: "Koed-Device owner-publisher:secret" },
      payload: input
    });
    expect(stale.statusCode).toBe(403);
    expect(stale.body).not.toContain("private publisher binding detail");
    await app.close();
  });
  it("accepts retained-source admission only from an authenticated owner publisher", async () => {
    const fixture = createFixture(),
      ruleId = randomUUID();
    const receipt = {
      pendingShareId: randomUUID(),
      membershipId: randomUUID(),
      membershipVersion: 2,
      authorityVersion: 2,
      publisherFence: 3,
      sourceRevision: 4
    };
    const admit = vi
      .fn<SharedMemoryRepository["readmitRepositorySharingRuleMember"]>()
      .mockResolvedValue(receipt);
    fixture.repository.readmitRepositorySharingRuleMember = admit;
    const app = await buildTestServer(fixture);
    const input = {
      mutationId: randomUUID(),
      consentId: randomUUID(),
      logicalMemoryId: fixture.ids.logicalMemory,
      membership: {
        selectionSnapshotVersion: randomUUID(),
        sourceContextHash: hash,
        selectorBindingHash: hash,
        gitContextVersion: 1,
        folderContextVersion: 1,
        expectedAuthorityVersion: 2,
        expectedMembershipVersion: 1,
        expectedGrantVersion: 5,
        publisherFence: 3,
        sourceIdentity: {
          originatingDeploymentId: "native-A",
          originatingDeviceId: "device-A",
          logicalSessionId: "conversation-A"
        }
      }
    };
    const url = `/v1/shared-memory/repository-rules/${ruleId}/members/readmit`;
    const accepted = await app.inject({
      method: "POST",
      url,
      headers: { authorization: "Koed-Device owner-publisher:secret" },
      payload: input
    });
    expect(accepted.statusCode).toBe(202);
    expect(jsonBody(accepted)).toEqual({ admission: receipt });
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      { userId: fixture.ids.alice },
      { ...input, ruleId, publisherCredentialId: expect.any(String) }
    );
    for (const headers of [
      sessionHeaders(fixture.ids.alice),
      { authorization: "Koed-Device owner-share:secret" },
      { authorization: "Bearer personal-token" }
    ])
      expect([401, 403]).toContain(
        (await app.inject({ method: "POST", url, headers, payload: input }))
          .statusCode
      );
    for (const spoof of [
      { publisherCredentialId: randomUUID() },
      { source: { kind: "captured_session", sessionId: randomUUID() } },
      { existingSourceReadmission: { approved: true } }
    ])
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            headers: { authorization: "Koed-Device owner-publisher:secret" },
            payload: { ...input, ...spoof }
          })
        ).statusCode
      ).toBe(400);
    expect(admit).toHaveBeenCalledTimes(1);
    admit.mockRejectedValueOnce(
      new SharedMemoryAuthorizationError("private original source detail")
    );
    const denied = await app.inject({
      method: "POST",
      url,
      headers: { authorization: "Koed-Device owner-publisher:secret" },
      payload: input
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain("private original source detail");
    await app.close();
  });
  it("reviews destination policy without creating source, consent or grant authority", async () => {
    const fixture = createFixture();
    fixture.repository.getSharedMemoryCandidatePreviewAdmission = async (
      actor,
      input
    ) => {
      if (
        actor.userId !== fixture.ids.alice ||
        input.teamId !== fixture.ids.teamA ||
        input.teamWorkspaceId !== fixture.ids.workspaceA
      )
        throw new SharedMemoryAuthorizationError();
      if (input.representation !== "memory_events") return null;
      return {
        effectiveMaximumFidelity: "memory_events",
        effectiveIncludeCuratedMemory: false,
        teamPolicyVersion: 1,
        teamPolicyHash: hash,
        workspacePolicyVersion: 1,
        workspacePolicyHash: hash
      };
    };
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/teams/${fixture.ids.teamA}/workspaces/${fixture.ids.workspaceA}/sharing-review?representation=memory_events`;
    const owner = await app.inject({
      method: "GET",
      url,
      headers: sessionHeaders(fixture.ids.alice)
    });
    const device = await app.inject({
      method: "GET",
      url,
      headers: { authorization: "Koed-Device owner-share:secret" }
    });
    const denied = await app.inject({
      method: "GET",
      url,
      headers: sessionHeaders(fixture.ids.bob)
    });
    const token = await app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer personal-token" }
    });
    const mismatched = await app.inject({
      method: "GET",
      url: url.replace(fixture.ids.workspaceA, fixture.ids.workspaceB),
      headers: sessionHeaders(fixture.ids.alice)
    });
    const forbiddenSelector = await app.inject({
      method: "GET",
      url: `${url}&target=private-anchor`,
      headers: sessionHeaders(fixture.ids.alice)
    });
    const disallowedDetail = await app.inject({
      method: "GET",
      url: url.replace("memory_events", "lcm_leaves"),
      headers: sessionHeaders(fixture.ids.alice)
    });
    expect([
      owner.statusCode,
      device.statusCode,
      denied.statusCode,
      token.statusCode,
      mismatched.statusCode,
      forbiddenSelector.statusCode,
      disallowedDetail.statusCode
    ]).toEqual([200, 200, 403, 403, 403, 400, 409]);
    expect(jsonBody<unknown>(owner)).toMatchObject({
      review: {
        teamId: fixture.ids.teamA,
        workspaceId: fixture.ids.workspaceA,
        representation: "memory_events",
        teamPolicyVersion: 1,
        workspacePolicyVersion: 1
      }
    });
    expect(fixture.repositoryCalls).toBe(0);
    for (const name of [
      "consentId",
      "logicalMemoryId",
      "sourceSessionId",
      "grantId"
    ])
      expect(owner.body).not.toContain(name);
    await app.close();
  });

  it("returns sharing reasons only through owner management, including after Workspace removal", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/owned-shares/grant/${fixture.ids.grant}`;
    const owner = await app.inject({
      method: "GET",
      url,
      headers: sessionHeaders(fixture.ids.alice)
    });
    const device = await app.inject({
      method: "GET",
      url,
      headers: { authorization: "Koed-Device owner-share:secret" }
    });
    const teammate = await app.inject({
      method: "GET",
      url,
      headers: sessionHeaders(fixture.ids.bob)
    });
    const token = await app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer personal-token" }
    });
    expect([
      owner.statusCode,
      device.statusCode,
      teammate.statusCode,
      token.statusCode
    ]).toEqual([200, 200, 404, 403]);
    expect(jsonBody<unknown>(owner)).toMatchObject({
      preview: null,
      share: {
        sourceAccess: null,
        summary: {
          workspaceContentAccess: "unavailable",
          authorizedPreview: null,
          workspaceExclusion: null,
          sharingReasons: [
            {
              kind: "direct",
              rule: null,
              consentId: fixture.ids.consent,
              updateState: "paused"
            }
          ]
        }
      }
    });
    const team = await app.inject({
      method: "GET",
      url: `${scopedGrantUrl(fixture)}?representation=memory_events`,
      headers: sessionHeaders(fixture.ids.bob)
    });
    expect(team.statusCode).toBe(200);
    for (const field of [
      "sharingReasons",
      "consentId",
      "ownerPrincipalId",
      "sourceSessionId"
    ])
      expect(team.body).not.toContain(field);
    expect(owner.body).not.toContain("creatorAuthority");
    await app.close();
  });

  it("requires device approval and retains exact snapshot conversion scope on Conversation admission", async () => {
    const fixture = createFixture();
    const conversion = {
      reasonId: randomUUID(),
      consentId: randomUUID(),
      consentVersion: 2,
      sourceRevision: 1,
      maximumFidelity: "lcm_rollups" as const,
      includeCuratedMemory: false,
      expiresAt: null
    };
    const input = {
      ruleId: randomUUID(),
      mutationId: randomUUID(),
      logicalGrantId: randomUUID(),
      consentId: randomUUID(),
      logicalMemoryId: fixture.ids.logicalMemory,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      source: {
        kind: "captured_session" as const,
        sessionId: randomUUID(),
        logicalMemoryId: fixture.ids.logicalMemory
      },
      sourceCapabilities: ["lcm_rollups"],
      activationRepresentation: "lcm_rollups",
      preview: { previewId: randomUUID(), previewHash: hash },
      previewRevision: 1,
      maximumFidelity: "lcm_rollups",
      includeCuratedMemory: false,
      mode: "continuous",
      expiresAt: null,
      expectedGrantVersion: 3,
      effectivePrivacyPolicyHash: hash,
      snapshotConversion: conversion,
      authority: {
        action: SHARED_MEMORY_AUTHORITY,
        source: "device_action_grant" as const,
        referenceId: fixture.ids.actionGrantAuthority
      }
    };
    const create = vi
      .spyOn(fixture.repository, "createPendingConversationSharingRule")
      .mockImplementation((actor, request) =>
        fixture.repository.createPendingShare(actor, request)
      );
    const app = await buildTestServer(fixture, { replayReceipts: true });
    try {
      const url = "/v1/shared-memory/conversation-rules";
      for (const headers of [
        sessionHeaders(fixture.ids.alice),
        { authorization: "Bearer personal-token" },
        { authorization: "Koed-Device owner-share:secret" }
      ])
        expect(
          (await app.inject({ method: "POST", url, headers, payload: input }))
            .statusCode
        ).toBe("cookie" in headers ? 401 : 403);
      expect(create).not.toHaveBeenCalled();
      const probe = await app.inject({
        method: "POST",
        url: `${url}/receipt`,
        headers: {
          authorization: "Koed-Device owner-share:secret",
          "x-koed-action-grant": "hrg_test_shared_memory_secret"
        },
        payload: input
      });
      expect(probe.statusCode).toBe(200);
      expect(jsonBody(probe)).toEqual({
        ruleId: input.ruleId,
        pendingShare: null,
        receiptPending: true
      });
      expect(create).not.toHaveBeenCalled();
      const response = await app.inject({
        method: "POST",
        url,
        headers: {
          authorization: "Koed-Device owner-share:secret",
          "x-koed-action-grant": "hrg_test_shared_memory_secret"
        },
        payload: input
      });
      expect(response.statusCode).toBe(202);
      expect(create).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        {
          ...input,
          ruleCreation: {
            ruleId: input.ruleId,
            snapshotConversion: conversion,
            publisherCredentialId: expect.any(String),
            expectedGrantVersion: 3,
            effectivePrivacyPolicyHash: hash
          }
        }
      );
      const replay = await app.inject({
        method: "POST",
        url: `${url}/receipt`,
        headers: {
          authorization: "Koed-Device owner-share:secret",
          "x-koed-action-grant": "hrg_test_shared_memory_secret"
        },
        payload: input
      });
      expect(replay.statusCode).toBe(202);
      expect(jsonBody(replay)).toEqual(jsonBody(response));
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("reviews owned content policy and requires an exact device Action Grant to amend it", async () => {
    const fixture = createFixture();
    const ruleId = randomUUID();
    const review = contentPolicyReviewFixture({
      ruleId,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA
    });
    const read = vi
      .spyOn(fixture.repository, "getSharingRuleContentPolicyReview")
      .mockImplementation(async (actor) =>
        actor.userId === fixture.ids.alice ? review : null
      );
    const mutationId = randomUUID();
    const result = {
      mutationId,
      approvedAt: new Date().toISOString(),
      ruleId,
      state: review.state,
      authorityVersion: review.expectedAuthorityVersion + 1,
      publisherFence: review.publisherFence,
      contentPolicyVersion: 1,
      labels: review.labels,
      globalPolicyHash: review.globalPolicyHash,
      effectivePrivacyPolicyHash: review.effectivePrivacyPolicyHash,
      memberCount: review.memberCount
    };
    const amend = vi
      .spyOn(fixture.repository, "amendSharingRuleContentPolicy")
      .mockResolvedValue(result);
    const app = await buildTestServer(fixture);
    try {
      const reviewInput = {
        teamId: review.teamId,
        teamWorkspaceId: review.teamWorkspaceId,
        labels: review.labels
      };
      const reviewUrl = `/v1/shared-memory/sharing-rules/${ruleId}/content-policy-review`;
      const reviewed = await app.inject({
        method: "POST",
        url: reviewUrl,
        headers: sessionHeaders(fixture.ids.alice),
        payload: reviewInput
      });
      expect(reviewed.statusCode).toBe(200);
      expect(jsonBody(reviewed)).toEqual({ review });
      expect(read).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        { ruleId, ...reviewInput }
      );
      for (const [headers, expected] of [
        [sessionHeaders(fixture.ids.bob), 409],
        [{ authorization: "Bearer personal-token" }, 403]
      ] as const) {
        expect(
          (
            await app.inject({
              method: "POST",
              url: reviewUrl,
              headers,
              payload: reviewInput
            })
          ).statusCode
        ).toBe(expected);
      }
      const url = `/v1/shared-memory/sharing-rules/${ruleId}/content-policy`;
      const authority = {
        action: SHARED_MEMORY_AUTHORITY,
        source: "device_action_grant" as const,
        referenceId: fixture.ids.actionGrantAuthority
      };
      const payload = { mutationId, review, authority };
      for (const headers of [
        sessionHeaders(fixture.ids.alice),
        { authorization: "Bearer personal-token" },
        { authorization: "Koed-Device owner-share:secret" },
        {
          authorization: "Koed-Device reader:secret",
          "x-koed-action-grant": "hrg_test_shared_memory_secret"
        }
      ]) {
        expect(
          (await app.inject({ method: "POST", url, headers, payload }))
            .statusCode
        ).toBe("cookie" in headers ? 401 : 403);
      }
      const headers = {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      };
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/v1/shared-memory/sharing-rules/${randomUUID()}/content-policy`,
            headers,
            payload
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            headers,
            payload: { ...payload, labels: review.labels }
          })
        ).statusCode
      ).toBe(400);
      expect(amend).not.toHaveBeenCalled();
      const accepted = await app.inject({
        method: "POST",
        url,
        headers,
        payload
      });
      expect(accepted.statusCode).toBe(200);
      expect(jsonBody(accepted)).toEqual({ contentPolicyAmendment: result });
      expect(amend).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        payload
      );
      amend.mockResolvedValue({ ...result, mutationId: randomUUID() });
      expect(
        (await app.inject({ method: "POST", url, headers, payload })).statusCode
      ).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("requires device approval to remove an exclusion and rejects mismatched restoration receipts", async () => {
    const fixture = createFixture();
    const input = {
      logicalMemoryId: fixture.ids.logicalMemory,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA
    };
    const scope = {
      ...input,
      ownerUserId: fixture.ids.alice,
      shareGrantId: fixture.ids.grant,
      expectedGrantVersion: 2,
      expectedExclusionVersion: 1
    };
    const excluded = {
      id: randomUUID(),
      ...input,
      ownerUserId: fixture.ids.alice,
      version: 1,
      state: "excluded" as const,
      excludedAt: iso,
      restoredAt: null,
      updatedAt: iso
    };
    const review = {
      scope,
      source: { logicalMemoryId: input.logicalMemoryId, title: "Conversation" },
      team: { id: input.teamId, name: "Team" },
      workspace: { id: input.teamWorkspaceId, name: "Workspace" },
      exclusion: excluded,
      rules: [],
      authorityHash: hash,
      reviewHash: hash,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const read = vi.fn<
      SharedMemoryRepository["getWorkspaceConversationRestorationReview"]
    >(async () => review);
    const restored = {
      ...excluded,
      state: "restored" as const,
      version: 2,
      restoredAt: iso
    };
    const mutate = vi.fn<
      SharedMemoryRepository["restoreWorkspaceConversation"]
    >(async () => restored);
    fixture.repository.getWorkspaceConversationRestorationReview = read;
    fixture.repository.restoreWorkspaceConversation = mutate;
    const app = await buildTestServer(fixture);
    try {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/v1/shared-memory/workspace-exclusions/restore-review",
            headers: sessionHeaders(fixture.ids.alice),
            payload: input
          })
        ).statusCode
      ).toBe(200);
      for (const url of [
        "/v1/shared-memory/workspace-exclusions/restore-review",
        "/v1/shared-memory/workspace-exclusions/restore"
      ]) {
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              headers: { authorization: "Bearer personal-token" },
              payload: {}
            })
          ).statusCode
        ).toBe(403);
      }
      const payload = {
        mutationId: randomUUID(),
        scope,
        restoration: review,
        authority: {
          action: SHARED_MEMORY_AUTHORITY,
          source: "device_action_grant",
          referenceId: fixture.ids.actionGrantAuthority
        }
      };
      const url = "/v1/shared-memory/workspace-exclusions/restore";
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            headers: { authorization: "Koed-Device owner-share:secret" },
            payload
          })
        ).statusCode
      ).toBe(403);
      expect(mutate).not.toHaveBeenCalled();
      const headers = {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      };
      const accepted = await app.inject({
        method: "POST",
        url,
        headers,
        payload
      });
      expect(accepted.statusCode).toBe(200);
      expect(jsonBody(accepted)).toEqual({ exclusion: restored });
      expect(mutate).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        payload
      );
      mutate.mockResolvedValue({
        ...restored,
        state: "excluded",
        restoredAt: null
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            headers,
            payload: { ...payload, mutationId: randomUUID() }
          })
        ).statusCode
      ).toBe(403);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("reviews and applies an exact owned Workspace exclusion and rejects Personal API Tokens", async () => {
    const fixture = createFixture();
    const input = {
      logicalMemoryId: fixture.ids.logicalMemory,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA
    };
    const scope = {
      ...input,
      ownerUserId: fixture.ids.alice,
      expectedExclusionVersion: 0,
      shareGrantId: fixture.ids.grant,
      expectedGrantVersion: 1
    };
    const review = {
      scope,
      source: { logicalMemoryId: input.logicalMemoryId, title: "Conversation" },
      team: { id: input.teamId, name: "Team" },
      workspace: { id: input.teamWorkspaceId, name: "Workspace" },
      exclusion: null
    };
    const read = vi.fn<
      SharedMemoryRepository["getWorkspaceConversationExclusionReview"]
    >(async (actor) => (actor.userId === fixture.ids.alice ? review : null));
    fixture.repository.getWorkspaceConversationExclusionReview = read;
    const exclusion = {
      id: randomUUID(),
      ...input,
      ownerUserId: fixture.ids.alice,
      version: 1,
      state: "excluded" as const,
      excludedAt: iso,
      restoredAt: null,
      updatedAt: iso
    };
    const mutate = vi.fn<
      SharedMemoryRepository["excludeWorkspaceConversation"]
    >(async () => exclusion);
    fixture.repository.excludeWorkspaceConversation = mutate;
    const app = await buildTestServer(fixture);
    try {
      const reviewed = await app.inject({
        method: "POST",
        url: "/v1/shared-memory/workspace-exclusions/review",
        headers: sessionHeaders(fixture.ids.alice),
        payload: input
      });
      expect(reviewed.statusCode).toBe(200);
      expect(jsonBody(reviewed)).toEqual({ review });
      const payload = {
        mutationId: randomUUID(),
        scope,
        authority: authority()
      };
      const applied = await app.inject({
        method: "POST",
        url: "/v1/shared-memory/workspace-exclusions",
        headers: sessionHeaders(fixture.ids.alice),
        payload
      });
      expect(applied.statusCode).toBe(200);
      expect(jsonBody(applied)).toEqual({ exclusion });
      expect(mutate).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        {
          ...payload,
          authority: {
            ...authority(),
            referenceId: fixture.ids.sessionAuthority
          }
        }
      );
      for (const url of [
        "/v1/shared-memory/workspace-exclusions/review",
        "/v1/shared-memory/workspace-exclusions"
      ]) {
        const denied = await app.inject({
          method: "POST",
          url,
          headers: { authorization: "Bearer personal-token" },
          payload: {}
        });
        expect(denied.statusCode).toBe(403);
      }
      expect(read).toHaveBeenCalledTimes(1);
      expect(mutate).toHaveBeenCalledTimes(1);
      mutate.mockResolvedValue({
        ...exclusion,
        teamWorkspaceId: fixture.ids.workspaceB
      });
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/v1/shared-memory/workspace-exclusions",
            headers: sessionHeaders(fixture.ids.alice),
            payload: { ...payload, mutationId: randomUUID() }
          })
        ).statusCode
      ).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("reviews rule detail for its owner and requires device approval for the exact amendment", async () => {
    const fixture = createFixture(),
      ruleId = randomUUID();
    const review = sharingRuleDetailReviewSchema.parse({
      ruleId,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      selectorKind: "folder",
      state: "paused",
      maximumFidelity: "lcm_rollups",
      includeCuratedMemory: false,
      previousMaximumFidelity: "lcm_leaves",
      previousIncludeCuratedMemory: false,
      expectedAuthorityVersion: 3,
      publisherFence: 1,
      teamPolicyVersion: 1,
      teamPolicyHash: hash,
      workspacePolicyVersion: 1,
      workspacePolicyHash: hash,
      effectivePrivacyPolicyHash: hash,
      policyBindingHash: hash,
      memberBindingHash: hash,
      memberCount: 2,
      ownerPolicyExpansionCount: 0,
      disclosureIncrease: false,
      teamName: "Koed Team",
      workspaceName: "Engineering",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      reviewHash: hash
    });
    const read = vi.fn<SharedMemoryRepository["getSharingRuleDetailReview"]>(
      async (actor) => (actor.userId === fixture.ids.alice ? review : null)
    );
    fixture.repository.getSharingRuleDetailReview = read;
    const mutationId = randomUUID(),
      approvedAt = new Date().toISOString();
    const result = {
      mutationId,
      approvedAt,
      ruleId,
      state: "paused" as const,
      authorityVersion: 4,
      publisherFence: 1,
      maximumFidelity: "lcm_rollups" as const,
      includeCuratedMemory: false,
      memberCount: 2
    };
    const amend = vi.fn<SharedMemoryRepository["amendSharingRuleDetail"]>(
      async () => result
    );
    fixture.repository.amendSharingRuleDetail = amend;
    const app = await buildTestServer(fixture);
    try {
      const reviewInput = {
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        maximumFidelity: "lcm_rollups",
        includeCuratedMemory: false
      };
      const reviewed = await app.inject({
        method: "POST",
        url: `/v1/shared-memory/sharing-rules/${ruleId}/detail-review`,
        headers: sessionHeaders(fixture.ids.alice),
        payload: reviewInput
      });
      expect(reviewed.statusCode).toBe(200);
      expect(jsonBody(reviewed)).toEqual({ review });
      expect(read).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        { ...reviewInput, ruleId }
      );
      const reviewUrl = `/v1/shared-memory/sharing-rules/${ruleId}/detail-review`;
      expect(
        (
          await app.inject({
            method: "POST",
            url: reviewUrl,
            headers: sessionHeaders(fixture.ids.bob),
            payload: reviewInput
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: "POST",
            url: reviewUrl,
            headers: { authorization: "Bearer personal-token" },
            payload: reviewInput
          })
        ).statusCode
      ).toBe(403);
      const url = `/v1/shared-memory/sharing-rules/${ruleId}/detail`;
      const authority = {
        action: SHARED_MEMORY_AUTHORITY,
        source: "device_action_grant" as const,
        referenceId: fixture.ids.actionGrantAuthority
      };
      const payload = { mutationId, review, authority };
      for (const headers of [
        sessionHeaders(fixture.ids.alice),
        { authorization: "Bearer personal-token" },
        { authorization: "Koed-Device owner-share:secret" },
        {
          authorization: "Koed-Device reader:secret",
          "x-koed-action-grant": "hrg_test_shared_memory_secret"
        }
      ]) {
        const denied = await app.inject({
          method: "POST",
          url,
          headers,
          payload
        });
        expect(denied.statusCode).toBe("cookie" in headers ? 401 : 403);
      }
      const headers = {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      };
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/v1/shared-memory/sharing-rules/${randomUUID()}/detail`,
            headers,
            payload
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            headers,
            payload: { ...payload, maximumFidelity: "memory_events" }
          })
        ).statusCode
      ).toBe(400);
      expect(amend).not.toHaveBeenCalled();
      const accepted = await app.inject({
        method: "POST",
        url,
        headers,
        payload
      });
      expect(accepted.statusCode).toBe(200);
      expect(jsonBody(accepted)).toEqual({ detailAmendment: result });
      expect(amend).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        { mutationId, review, authority }
      );
    } finally {
      await app.close();
    }
  });

  it.each(["pause", "resume", "stop", "retry"] as const)(
    "routes reviewed sharing rule %s with exact destination and versions",
    async (controlAction) => {
      const fixture = createFixture();
      const ruleId = randomUUID(),
        reasonId = randomUUID();
      const controlled = {
        ruleId,
        reasonId,
        shareGrantId: fixture.ids.grant,
        state:
          controlAction === "pause"
            ? ("paused" as const)
            : controlAction === "stop"
              ? ("stopped" as const)
              : ("active" as const),
        authorityVersion: 4,
        consentVersion: 4,
        grantVersion: 8,
        publisherFence: 1,
        catchUpState:
          controlAction === "resume" || controlAction === "retry"
            ? ("queued" as const)
            : ("idle" as const)
      };
      const control = vi
        .fn<SharedMemoryRepository["controlConversationSharingRule"]>()
        .mockResolvedValue(controlled);
      fixture.repository.controlConversationSharingRule = control;
      const app = await buildTestServer(fixture);
      const payload = {
        mutationId: randomUUID(),
        reasonId,
        shareGrantId: fixture.ids.grant,
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        expectedAuthorityVersion: 3,
        expectedGrantVersion: 7,
        controlAction,
        authority: authority()
      };
      const response = await app.inject({
        method: "POST",
        url: `/v1/shared-memory/sharing-rules/${ruleId}/control`,
        headers: sessionHeaders(fixture.ids.alice),
        payload
      });
      expect(response.statusCode).toBe(200);
      expect(jsonBody(response)).toEqual({ control: controlled });
      expect(control).toHaveBeenCalledExactlyOnceWith(
        { userId: fixture.ids.alice },
        {
          ruleId,
          reasonId,
          shareGrantId: fixture.ids.grant,
          mutationId: payload.mutationId,
          expectedAuthorityVersion: 3,
          expectedGrantVersion: 7,
          action: controlAction,
          destination: {
            teamId: fixture.ids.teamA,
            teamWorkspaceId: fixture.ids.workspaceA
          },
          authority: {
            ...authority(),
            referenceId: fixture.ids.sessionAuthority
          }
        }
      );
      await app.close();
    }
  );

  it("rejects API Tokens, unapproved devices and malformed sharing rule controls before mutation", async () => {
    const fixture = createFixture();
    const control =
      vi.fn<SharedMemoryRepository["controlConversationSharingRule"]>();
    fixture.repository.controlConversationSharingRule = control;
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/sharing-rules/${randomUUID()}/control`;
    const payload = {
      mutationId: randomUUID(),
      reasonId: randomUUID(),
      shareGrantId: fixture.ids.grant,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      expectedAuthorityVersion: 3,
      expectedGrantVersion: 7,
      controlAction: "stop",
      authority: authority()
    };
    const bearer = await app.inject({
      method: "POST",
      url,
      headers: { authorization: "Bearer personal-token" },
      payload: {}
    });
    const malformed = await app.inject({
      method: "POST",
      url,
      headers: sessionHeaders(fixture.ids.alice),
      payload: { ...payload, expectedGrantVersion: 0 }
    });
    const extra = await app.inject({
      method: "POST",
      url,
      headers: sessionHeaders(fixture.ids.alice),
      payload: { ...payload, maximumFidelity: "memory_events" }
    });
    const devicePayload = {
      ...payload,
      authority: {
        action: SHARED_MEMORY_AUTHORITY,
        source: "device_action_grant",
        referenceId: fixture.ids.actionGrantAuthority
      }
    };
    const unapproved = await app.inject({
      method: "POST",
      url,
      headers: { authorization: "Koed-Device owner-share:secret" },
      payload: devicePayload
    });
    const wrongGrant = await app.inject({
      method: "POST",
      url,
      headers: {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "invalid-grant"
      },
      payload: devicePayload
    });
    const readOnly = await app.inject({
      method: "POST",
      url,
      headers: {
        authorization: "Koed-Device reader:secret",
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      },
      payload: devicePayload
    });
    expect([
      bearer.statusCode,
      malformed.statusCode,
      extra.statusCode,
      unapproved.statusCode,
      wrongGrant.statusCode,
      readOnly.statusCode
    ]).toEqual([403, 400, 400, 403, 403, 403]);
    expect(control).not.toHaveBeenCalled();
    await app.close();
  });

  it("reviews and explicitly updates an owned Project snapshot without accepting another Workspace", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/share-grants/${fixture.ids.grant}/repository-snapshot`;
    const preview = await app.inject({
      method: "GET",
      url: `${url}/review`,
      headers: sessionHeaders(fixture.ids.alice)
    });
    expect(preview.statusCode).toBe(200);
    const review = teamRepositorySnapshotReviewSchema.parse(
      jsonBody<{ review: unknown }>(preview).review
    );
    const payload = {
      mutationId: randomUUID(),
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      expected: review,
      authority: { action: SHARED_MEMORY_AUTHORITY, source: "browser_session" }
    };
    const before = fixture.repositoryCalls;
    const wrong = await app.inject({
      method: "POST",
      url,
      headers: sessionHeaders(fixture.ids.alice),
      payload: { ...payload, teamWorkspaceId: fixture.ids.workspaceB }
    });
    expect(wrong.statusCode).toBe(409);
    expect(fixture.repositoryCalls).toBe(before);
    const update = await app.inject({
      method: "POST",
      url,
      headers: sessionHeaders(fixture.ids.alice),
      payload
    });
    expect(update.statusCode).toBe(200);
    expect(
      jsonBody<{
        grant: { repositorySnapshot: unknown; grantVersion: number };
      }>(update).grant
    ).toMatchObject({
      repositorySnapshot: review.currentSnapshot,
      grantVersion: 2
    });
    const stale = await app.inject({
      method: "POST",
      url,
      headers: sessionHeaders(fixture.ids.alice),
      payload: { ...payload, mutationId: randomUUID() }
    });
    expect(stale.statusCode).toBe(409);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `${url}/review`,
          headers: sessionHeaders(fixture.ids.bob)
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `${url}/review`,
          headers: { authorization: "Bearer personal-api-token" }
        })
      ).statusCode
    ).toBe(403);
    await app.close();
  });

  it("requires device-bound provenance for candidate admission", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const candidate = {
      ...capturedIntent(fixture),
      logicalMemoryId: fixture.ids.logicalMemory,
      candidateHash: hash,
      sourceRevision: 1,
      itemCount: 1,
      excludedItemCount: 0,
      manifest: [{ sourceId: fixture.ids.source, revisionHash: hash }],
      byteCount: 128,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      maximumFidelity: "memory_events" as const,
      includeCuratedMemory: false,
      expiresAt: null
    };
    const browser = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/candidate-previews",
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        ...candidate,
        sourceDeploymentProtocolId: randomUUID(),
        sourceOwnerPrincipalId: fixture.ids.alice,
        authority: authority()
      }
    });
    const missingProvenance = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/candidate-previews",
      headers: {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      },
      payload: {
        ...candidate,
        authority: {
          action: SHARED_MEMORY_AUTHORITY,
          source: "device_action_grant",
          referenceId: fixture.ids.actionGrantAuthority
        }
      }
    });

    expect([browser.statusCode, missingProvenance.statusCode]).toEqual([
      400, 400
    ]);
    await app.close();
  });

  it("reports Action Grant binding failures with safe reference-only diagnostics", async () => {
    const fixture = createFixture();
    const diagnostics: Array<
      Parameters<NonNullable<SharedMemoryRouteContext["reportDiagnostic"]>>[0]
    > = [];
    const app = await buildTestServer(fixture, {
      reportDiagnostic: (diagnostic) => diagnostics.push(diagnostic)
    });
    const response = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/transcript-access/revoke`,
      headers: {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "hrg_changed_secret"
      },
      payload: {
        mutationId: randomUUID(),
        teamId: fixture.ids.teamA,
        expectedVersion: 1,
        reasonCode: "owner_revoked",
        authority: {
          action: SHARED_MEMORY_AUTHORITY,
          source: "device_action_grant",
          referenceId: fixture.ids.actionGrantAuthority
        }
      }
    });

    expect(response.statusCode).toBe(403);
    expect(jsonBody<{ error: string }>(response)).toEqual({
      error: "Shared Memory operation is not authorized"
    });
    expect(diagnostics).toEqual([
      {
        code: "shared_memory_action_grant_binding_failed",
        operation: "shared_memory.transcript_access.revoke",
        publicGrantReference: fixture.ids.actionGrantAuthority,
        failureStage: "action_grant_execution",
        httpStatus: 403
      }
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("hrg_changed_secret");
    await app.close();
  });

  it("grants and revokes independent Team Conversation source access", async () => {
    const fixture = createFixture();
    const grant = vi.spyOn(
      fixture.sourceRepository,
      "putTeamConversationSourceGrant"
    );
    const revokeGrant = vi.spyOn(
      fixture.sourceRepository,
      "revokeTeamConversationSourceGrant"
    );
    const signAntigravityClosure = vi.fn((): never => {
      throw new Error("The repository owns source selection and signature use");
    });
    const app = await buildTestServer(fixture, { signAntigravityClosure });
    const put = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/transcript-access`,
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        mutationId: randomUUID(),
        teamId: fixture.ids.teamA,
        expectedVersion: 0,
        mode: "continuous",
        authority: authority()
      }
    });
    const revoke = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/transcript-access/revoke`,
      headers: {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      },
      payload: {
        mutationId: randomUUID(),
        teamId: fixture.ids.teamA,
        expectedVersion: 1,
        reasonCode: "owner_revoked",
        authority: {
          action: SHARED_MEMORY_AUTHORITY,
          source: "device_action_grant",
          referenceId: fixture.ids.actionGrantAuthority
        }
      }
    });

    expect(put.statusCode).toBe(201);
    expect(
      jsonBody<{ transcriptAccess: Record<string, unknown> }>(put)
    ).toMatchObject({
      transcriptAccess: {
        shareGrantId: fixture.ids.grant,
        teamId: fixture.ids.teamA,
        mode: "continuous",
        version: 1,
        lifecycle: "active"
      }
    });
    expect(revoke.statusCode).toBe(200);
    expect(
      jsonBody<{ transcriptAccess: Record<string, unknown> }>(revoke)
    ).toMatchObject({
      transcriptAccess: {
        version: 2,
        lifecycle: "revoked"
      }
    });
    expect(grant).toHaveBeenCalledWith(
      { userId: fixture.ids.alice },
      expect.objectContaining({ signAntigravityClosure })
    );
    expect(revokeGrant.mock.calls[0]?.[1]).not.toHaveProperty(
      "signAntigravityClosure"
    );
    expect(signAntigravityClosure).not.toHaveBeenCalled();
    expect(put.body).not.toContain(fixture.ids.sourceArtifact);
    expect(revoke.body).not.toContain("creatorAuthority");
    await app.close();
  });

  it("denies API Tokens and unrelated Users from source grant management", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const payload = {
      mutationId: randomUUID(),
      teamId: fixture.ids.teamA,
      expectedVersion: 0,
      mode: "continuous",
      authority: authority()
    };
    const bearer = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/transcript-access`,
      headers: { authorization: "Bearer personal-api-token" },
      payload
    });
    const unrelated = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/transcript-access`,
      headers: sessionHeaders(fixture.ids.carol),
      payload: { ...payload, mutationId: randomUUID() }
    });

    expect([bearer.statusCode, unrelated.statusCode]).toEqual([403, 403]);
    expect(fixture.repositoryCalls).toBe(1);
    await app.close();
  });

  it("accepts one bounded Personal Note source only from the approved owner device", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const pendingShareId = randomUUID();
    const noteId = randomUUID();
    const memoryEventId = randomUUID();
    const logicalMemoryId = randomUUID();
    const source = {
      kind: "personal_note" as const,
      noteId,
      noteRevision: 1,
      memoryEventId,
      logicalMemoryId
    };
    const candidate = {
      source,
      sourceCapabilities: ["memory_events" as const],
      activationRepresentation: "memory_events" as const,
      mode: "snapshot" as const,
      expiresAt: null,
      logicalMemoryId,
      sourceRevision: 1,
      candidateHash: "c".repeat(64),
      itemCount: 1,
      excludedItemCount: 0,
      manifest: [{ sourceId: memoryEventId, revisionHash: "d".repeat(64) }],
      byteCount: 128,
      items: [
        {
          id: memoryEventId,
          representation: "memory_events" as const,
          sequence: 1,
          occurredAt: iso,
          sourceItems: [
            {
              id: memoryEventId,
              sourceKind: "user_message" as const,
              occurredAt: iso,
              body: "Ship on Tuesday.",
              actorName: null,
              toolName: null,
              toolCallId: null
            }
          ]
        }
      ]
    };
    const payload = {
      sourceDeploymentProtocolId: randomUUID(),
      sourceOwnerPrincipalId: randomUUID(),
      candidate
    };
    const accepted = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/pending-shares/${pendingShareId}/personal-note-source`,
      headers: { authorization: "Koed-Device owner-share:secret" },
      payload
    });
    const browser = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/pending-shares/${pendingShareId}/personal-note-source`,
      headers: sessionHeaders(fixture.ids.alice),
      payload
    });
    const reader = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/pending-shares/${pendingShareId}/personal-note-source`,
      headers: { authorization: "Koed-Device reader:secret" },
      payload
    });

    expect(accepted.statusCode, accepted.body).toBe(200);
    expect([browser.statusCode, reader.statusCode]).toEqual([401, 403]);
    expect(fixture.personalNoteUpload).toMatchObject({
      pendingShareId,
      sourceDeploymentProtocolId: payload.sourceDeploymentProtocolId,
      sourceOwnerPrincipalId: payload.sourceOwnerPrincipalId,
      candidate: { source, itemCount: 1, sourceRevision: 1 }
    });
    await app.close();
  });

  it("advances a continuous Personal Note only through its scoped owner device", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const noteId = randomUUID();
    const memoryEventId = randomUUID();
    const logicalMemoryId = randomUUID();
    const mutationId = randomUUID();
    const candidate = {
      source: {
        kind: "personal_note" as const,
        noteId,
        noteRevision: 2,
        memoryEventId,
        logicalMemoryId
      },
      sourceCapabilities: ["memory_events" as const],
      activationRepresentation: "memory_events" as const,
      mode: "continuous" as const,
      expiresAt: null,
      logicalMemoryId,
      sourceRevision: 2,
      candidateHash: "c".repeat(64),
      itemCount: 1,
      excludedItemCount: 0,
      manifest: [{ sourceId: memoryEventId, revisionHash: "d".repeat(64) }],
      byteCount: 128,
      items: [
        {
          id: memoryEventId,
          representation: "memory_events" as const,
          sequence: 2,
          occurredAt: iso,
          sourceItems: [
            {
              id: memoryEventId,
              sourceKind: "user_message" as const,
              occurredAt: iso,
              body: "Updated Personal Note.",
              actorName: null,
              toolName: null,
              toolCallId: null
            }
          ]
        }
      ]
    };
    const payload = {
      mutationId,
      sourceDeploymentProtocolId: randomUUID(),
      sourceOwnerPrincipalId: fixture.ids.alice,
      candidate
    };
    const accepted = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/personal-note-revisions/advance",
      headers: { authorization: "Koed-Device owner-share:secret" },
      payload
    });
    const apiToken = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/personal-note-revisions/advance",
      headers: { authorization: "Bearer personal-api-token" },
      payload
    });
    const reader = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/personal-note-revisions/advance",
      headers: { authorization: "Koed-Device reader:secret" },
      payload
    });
    const unrelatedOwner = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/personal-note-revisions/advance",
      headers: { authorization: "Koed-Device share:secret" },
      payload
    });
    const malformed = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/personal-note-revisions/advance",
      headers: { authorization: "Koed-Device owner-share:secret" },
      payload: {
        mutationId: randomUUID(),
        sourceDeploymentProtocolId: payload.sourceDeploymentProtocolId,
        sourceOwnerPrincipalId: payload.sourceOwnerPrincipalId,
        candidate: { ...candidate, mode: "snapshot" }
      }
    });

    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(
      jsonBody<{ pendingShares: unknown[] }>(accepted).pendingShares
    ).toHaveLength(1);
    expect(jsonBody<{ outcomes: unknown[] }>(accepted).outcomes).toHaveLength(
      1
    );
    expect([
      apiToken.statusCode,
      reader.statusCode,
      unrelatedOwner.statusCode
    ]).toEqual([403, 403, 403]);
    expect(malformed.statusCode).toBe(400);
    expect(fixture.continuousNoteAdvancement).toMatchObject({
      mutationId,
      candidate: {
        source: candidate.source,
        sourceRevision: 2,
        mode: "continuous"
      }
    });
    expect(fixture.continuousNoteAdvancement?.deviceCredentialId).toEqual(
      expect.any(String)
    );
    expect(fixture.repositoryCalls).toBe(2);
    await app.close();
  });

  it("requires fresh browser authentication to grant source access", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture, {
      sessionCreatedAt: new Date(Date.now() - 60 * 60 * 1000)
    });
    const response = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/transcript-access`,
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        mutationId: randomUUID(),
        teamId: fixture.ids.teamA,
        expectedVersion: 0,
        mode: "continuous",
        authority: authority()
      }
    });

    expect(response.statusCode).toBe(403);
    expect(fixture.repositoryCalls).toBe(0);
    await app.close();
  });

  it("denies API Tokens from owner mutations, previews, and Team reads", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const bearer = { authorization: "Bearer personal-api-token" };

    const selection = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/fidelity-bundle`,
      headers: bearer,
      payload: fidelityBody(fixture)
    });
    const preview = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/previews",
      headers: bearer,
      payload: {
        ...capturedIntent(fixture),
        logicalMemoryId: fixture.ids.logicalMemory,
        remoteReplicaId: fixture.ids.remoteReplica,
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        authority: authority()
      }
    });
    const read = await app.inject({
      method: "GET",
      url: `${scopedGrantUrl(fixture)}?representation=memory_events`,
      headers: bearer
    });
    const index = await app.inject({
      method: "GET",
      url: workspaceGrantIndexUrl(fixture),
      headers: bearer
    });
    const ownerIndex = await app.inject({
      method: "GET",
      url: ownerGrantIndexUrl(fixture),
      headers: bearer
    });

    expect([
      selection.statusCode,
      preview.statusCode,
      read.statusCode,
      index.statusCode,
      ownerIndex.statusCode
    ]).toEqual([403, 403, 403, 403, 403]);
    expect(fixture.repositoryCalls).toBe(0);
    await app.close();
  });

  it("lists every current grant state only for the source owner", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const owner = await app.inject({
      method: "GET",
      url: `${ownerGrantIndexUrl(fixture)}?limit=25&offset=0`,
      headers: sessionHeaders(fixture.ids.alice)
    });
    const ownerDevice = await app.inject({
      method: "GET",
      url: ownerGrantIndexUrl(fixture),
      headers: { authorization: "Koed-Device owner-share:secret" }
    });
    const teammate = await app.inject({
      method: "GET",
      url: ownerGrantIndexUrl(fixture),
      headers: sessionHeaders(fixture.ids.bob)
    });

    expect([
      owner.statusCode,
      ownerDevice.statusCode,
      teammate.statusCode
    ]).toEqual([200, 200, 403]);
    expect(
      jsonBody<{ shareGrants: SharedMemoryGrantRecord[] }>(owner)
    ).toMatchObject({
      shareGrants: [
        {
          id: fixture.ids.grant,
          logicalMemoryId: fixture.ids.logicalMemory,
          ownerUserId: fixture.ids.alice,
          grantVersion: 1
        }
      ]
    });
    expect(owner.body).not.toContain("remoteReplicaId");
    expect(owner.body).not.toContain("creatorAuthority");
    expect(fixture.lastOwnerListInput).toEqual({
      logicalMemoryId: fixture.ids.logicalMemory,
      limit: 50,
      offset: 0
    });
    await app.close();
  });

  it("creates a persisted authoritative preview and returns a safe DTO", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const response = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/previews",
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        ...capturedIntent(fixture),
        logicalMemoryId: fixture.ids.logicalMemory,
        remoteReplicaId: fixture.ids.remoteReplica,
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        authority: authority()
      }
    });

    expect(response.statusCode).toBe(200);
    const body = jsonBody<{ preview: Record<string, unknown> }>(response);
    expect(body.preview).toMatchObject({
      previewId: fixture.ids.preview,
      previewHash: hash,
      previewRevision: 1,
      logicalMemoryId: fixture.ids.logicalMemory,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      representation: "memory_events",
      sourceContentHash: hash,
      sourceRevision: 1,
      sourceHash: hash
    });
    expect(response.body).toContain("server-loaded source");
    expect(response.body).not.toContain("remoteReplicaId");
    expect(response.body).not.toContain("ownerPrincipalId");
    expect(response.body).not.toContain("deviceProvenanceHash");
    expect(response.body).not.toContain(fixture.ids.remoteReplica);
    expect(fixture.browserAuthorityReferenceIds).toEqual([
      fixture.ids.sessionAuthority
    ]);
    await app.close();
  });

  it("authorizes hierarchical previews cumulatively and Curated Memory separately", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.alice);
    const base = {
      ...capturedIntent(fixture),
      logicalMemoryId: fixture.ids.logicalMemory,
      remoteReplicaId: fixture.ids.remoteReplica,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      authority: authority()
    };
    const cumulative = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/previews",
      headers,
      payload: {
        ...base,
        activationRepresentation: "lcm_rollups",
        maximumFidelity: "memory_events",
        includeCuratedMemory: false
      }
    });
    const curatedDenied = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/previews",
      headers,
      payload: {
        ...base,
        activationRepresentation: "curated_assertions",
        maximumFidelity: "memory_events",
        includeCuratedMemory: false
      }
    });
    const curatedAllowed = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/previews",
      headers,
      payload: {
        ...base,
        activationRepresentation: "curated_assertions",
        maximumFidelity: "lcm_rollups",
        includeCuratedMemory: true
      }
    });

    expect([
      cumulative.statusCode,
      curatedDenied.statusCode,
      curatedAllowed.statusCode
    ]).toEqual([200, 400, 200]);
    expect(fixture.repositoryCalls).toBe(2);
    await app.close();
  });

  it("removes standalone consent and direct Share Grant activation endpoints", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const preview = { previewId: fixture.ids.preview, previewHash: hash };

    const consent = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/teams/${fixture.ids.teamA}/workspaces/${fixture.ids.workspaceA}/consents`,
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        ...capturedIntent(fixture, "memory_events", "snapshot"),
        consentId: fixture.ids.consent,
        logicalMemoryId: fixture.ids.logicalMemory,
        preview,
        previewRevision: 1,
        mode: "snapshot",
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        authority: authority()
      }
    });
    const grant = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/share-grants",
      headers: {
        authorization: "Koed-Device owner-share:secret",
        "x-koed-action-grant": "hrg_test_shared_memory_secret"
      },
      payload: {
        ...capturedIntent(fixture, "memory_events", "continuous"),
        mutationId: randomUUID(),
        logicalGrantId: fixture.ids.logicalGrant,
        logicalMemoryId: fixture.ids.logicalMemory,
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        consentId: fixture.ids.consent,
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        authority: {
          action: SHARED_MEMORY_AUTHORITY,
          source: "device_action_grant",
          referenceId: fixture.ids.actionGrantAuthority
        }
      }
    });
    const browserReferenceId = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/share-grants",
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        ...capturedIntent(fixture, "memory_events", "snapshot"),
        mutationId: randomUUID(),
        logicalGrantId: randomUUID(),
        logicalMemoryId: fixture.ids.logicalMemory,
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        consentId: fixture.ids.consent,
        authority: {
          ...authority(),
          referenceId: randomUUID()
        }
      }
    });

    expect([
      consent.statusCode,
      grant.statusCode,
      browserReferenceId.statusCode
    ]).toEqual([404, 404, 404]);
    expect(fixture.browserAuthorityReferenceIds).toEqual([]);
    expect(consent.body).not.toContain("remoteReplicaId");
    expect(consent.body).not.toContain("previewId");
    expect(consent.body).not.toContain(fixture.ids.remoteReplica);
    expect(grant.body).not.toContain("creatorAuthority");
    await app.close();
  });

  it("creates a share and queues a cumulative fidelity change", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.alice);
    const preview = { previewId: fixture.ids.preview, previewHash: hash };
    const share = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/pending-shares",
      headers,
      payload: {
        ...capturedIntent(fixture, "memory_events", "snapshot"),
        mutationId: randomUUID(),
        logicalGrantId: fixture.ids.logicalGrant,
        consentId: fixture.ids.consent,
        logicalMemoryId: fixture.ids.logicalMemory,
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        preview,
        previewRevision: 1,
        mode: "snapshot",
        maximumFidelity: "memory_events",
        includeCuratedMemory: true,
        authority: authority()
      }
    });
    const change = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/fidelity-bundle`,
      headers,
      payload: {
        ...capturedIntent(fixture, "lcm_leaves", "continuous"),
        mutationId: randomUUID(),
        consentId: fixture.ids.consent,
        logicalMemoryId: fixture.ids.logicalMemory,
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        preview,
        previewRevision: 1,
        mode: "continuous",
        maximumFidelity: "lcm_leaves",
        includeCuratedMemory: false,
        expectedGrantVersion: 1,
        authority: authority()
      }
    });
    expect([share.statusCode, change.statusCode]).toEqual([202, 200]);
    expect(fixture.cumulativeMaterializations).toEqual([]);
    expect(change.json()).toMatchObject({
      pendingShare: {
        activationRepresentation: "lcm_leaves",
        maximumFidelity: "lcm_leaves",
        includeCuratedMemory: false,
        state: "preparing",
        stage: "accepted"
      }
    });
    for (const [response, expectedGrantVersion] of [
      [share, null],
      [change, 1]
    ] as const) {
      const pendingShare = response.json().pendingShare;
      expect(pendingShareSchema.safeParse(pendingShare).success).toBe(true);
      expect(pendingShare.grantVersion).toBe(expectedGrantVersion);
      expect(pendingShare).not.toHaveProperty("teamWorkspaceId");
      expect(pendingShare).not.toHaveProperty("representation");
      expect(response.body).not.toContain("allowedRepresentations");
      expect(response.body).not.toContain("selectedRepresentation");
      expect(response.body).not.toContain("activeRepresentation");
    }
    await app.close();
  });

  it("rejects inline preview source payload smuggling before repository access", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.alice);
    const base = {
      ...capturedIntent(fixture),
      logicalMemoryId: fixture.ids.logicalMemory,
      remoteReplicaId: fixture.ids.remoteReplica,
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      maximumFidelity: "memory_events",
      includeCuratedMemory: false,
      authority: authority()
    };
    const inlineItems = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/previews",
      headers,
      payload: {
        ...base,
        binding: binding(),
        items: [sourceItem(fixture.ids)]
      }
    });
    const inlineClassification = await app.inject({
      method: "POST",
      url: "/v1/shared-memory/previews",
      headers,
      payload: {
        ...base,
        classification: { hiddenReasoning: true },
        content: { text: "smuggled source text" }
      }
    });

    expect([inlineItems.statusCode, inlineClassification.statusCode]).toEqual([
      400, 400
    ]);
    for (const response of [inlineItems, inlineClassification]) {
      expect(jsonBody<{ error: string }>(response).error).toBe(
        "Invalid request payload"
      );
      expect(response.body).not.toContain("smuggled source text");
    }
    expect(fixture.repositoryCalls).toBe(0);
    await app.close();
  });

  it("rejects inline consent/materialization payloads and malformed references", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.alice);
    const consentInlinePreview = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/teams/${fixture.ids.teamA}/workspaces/${fixture.ids.workspaceA}/consents`,
      headers,
      payload: {
        ...capturedIntent(fixture, "memory_events", "snapshot"),
        consentId: fixture.ids.consent,
        logicalMemoryId: fixture.ids.logicalMemory,
        preview: {
          previewId: fixture.ids.preview,
          previewHash: hash,
          binding: binding(),
          items: [sourceItem(fixture.ids)]
        },
        previewRevision: 1,
        mode: "snapshot",
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        authority: authority()
      }
    });
    const materializeInlineItems = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/representations/memory_events`,
      headers,
      payload: {
        mutationId: randomUUID(),
        consentId: fixture.ids.consent,
        expectedGrantVersion: 1,
        preview: { previewId: fixture.ids.preview, previewHash: hash },
        binding: binding(),
        items: [sourceItem(fixture.ids)]
      }
    });
    const malformedReference = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/representations/memory_events`,
      headers,
      payload: {
        mutationId: randomUUID(),
        consentId: fixture.ids.consent,
        expectedGrantVersion: 1,
        preview: { previewId: fixture.ids.preview, previewHash: "not-a-hash" }
      }
    });
    const legacyPolicyAliases = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/source-owner-policies/${fixture.ids.logicalMemory}`,
      headers,
      payload: {
        mutationId: randomUUID(),
        expectedCurrentVersion: 0,
        allowedRepresentations: [
          "memory_events",
          "lcm_leaves",
          "lcm_rollups",
          "memory_events"
        ]
      }
    });

    expect([
      consentInlinePreview.statusCode,
      materializeInlineItems.statusCode,
      malformedReference.statusCode,
      legacyPolicyAliases.statusCode
    ]).toEqual([404, 404, 404, 400]);
    await app.close();
  });

  it("maps owner authorization and stale replacement authority without repository detail", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const url = `/v1/shared-memory/share-grants/${fixture.ids.grant}/fidelity-bundle`;

    const denied = await app.inject({
      method: "PUT",
      url,
      headers: sessionHeaders(fixture.ids.bob),
      payload: fidelityBody(fixture)
    });
    const conflicted = await app.inject({
      method: "PUT",
      url,
      headers: sessionHeaders(fixture.ids.alice),
      payload: { ...fidelityBody(fixture), expectedGrantVersion: 999 }
    });

    expect(denied.statusCode).toBe(403);
    expect(jsonBody<{ error: string }>(denied).error).toBe(
      "Shared Memory operation is not authorized"
    );
    expect(denied.body).not.toContain("private source owner");
    expect(conflicted.statusCode).toBe(403);
    expect(jsonBody<{ error: string }>(conflicted).error).toBe(
      "Shared Memory operation is not authorized"
    );
    expect(conflicted.body).not.toContain("policy detail");
    await app.close();
  });

  it("requires exact device scopes while repository reads re-evaluate access", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const url = `${scopedGrantUrl(fixture)}?representation=memory_events`;

    const allowed = await app.inject({
      method: "GET",
      url,
      headers: { authorization: "Koed-Device reader:secret" }
    });
    const wrongScope = await app.inject({
      method: "GET",
      url,
      headers: { authorization: "Koed-Device share:secret" }
    });

    expect(allowed.statusCode).toBe(200);
    expect(wrongScope.statusCode).toBe(403);
    await app.close();
  });

  it("requires and preserves the concrete layer requested for a read", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.bob);
    const baseUrl = scopedGrantUrl(fixture);
    const omitted = await app.inject({ method: "GET", url: baseUrl, headers });
    const rollups = await app.inject({
      method: "GET",
      url: `${baseUrl}?representation=lcm_rollups`,
      headers
    });
    const curated = await app.inject({
      method: "GET",
      url: `${baseUrl}?representation=curated_assertions`,
      headers
    });

    expect(omitted.statusCode).toBe(400);
    expect(rollups.statusCode).toBe(200);
    expect(
      jsonBody<{
        sharedMemory: { representation: { representation: string } };
      }>(rollups).sharedMemory.representation.representation
    ).toBe("lcm_rollups");
    expect(curated.statusCode).toBe(403);
    await app.close();
  });

  it("returns the initial Shared Memory source and companion discussion under one authorization boundary", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const response = await app.inject({
      method: "GET",
      url: `${scopedGrantUrl(fixture)}/initial-view?representation=memory_events`,
      headers: { authorization: "Koed-Device reader:secret" }
    });

    expect(response.statusCode).toBe(200);
    const teamLogicalMemoryId = sharedMemoryGrantScopedSourceId(
      fixture.ids.grant,
      fixture.ids.logicalMemory
    );
    const teamCreatorId = sharedMemoryGrantScopedPrincipalId(
      fixture.ids.grant,
      fixture.ids.alice
    );
    const body = jsonBody<Record<string, unknown>>(response);
    expect(body).toMatchObject({
      sharedMemory: {
        grant: {
          id: fixture.ids.grant,
          teamId: fixture.ids.teamA,
          teamWorkspaceId: fixture.ids.workspaceA
        },
        representation: { sourceRevision: 1 },
        companionScope: {
          shareGrantId: fixture.ids.grant,
          logicalMemoryId: teamLogicalMemoryId
        },
        sourcePage: { itemOffset: 0, itemCount: 1 }
      },
      companion: {
        thread: {
          kind: "shared_session_discussion",
          shareGrantId: fixture.ids.grant,
          sharedLogicalMemoryId: teamLogicalMemoryId,
          createdByUserId: teamCreatorId
        },
        messages: {
          messages: [{ bodyText: "Review the shared source." }]
        }
      }
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(fixture.ids.logicalMemory);
    expect(serialized).not.toContain(fixture.ids.logicalGrant);
    expect(serialized).not.toContain(fixture.ids.consent);
    expect(serialized).not.toContain(fixture.ids.source);
    expect(serialized).not.toContain('"sourceRevisionHash"');
    expect(serialized).not.toContain('"fidelityPolicyRevision"');
    expect(serialized).not.toContain('"contentPolicyVersion"');
    expect(serialized).not.toContain('"classifierVersion"');
    await app.close();
  });

  it("returns bounded Shared Memory pages and rejects out-of-range boundaries", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const page = await app.inject({
      method: "GET",
      url: `${scopedGrantUrl(fixture)}/page?representation=memory_events&direction=older&limit=1`,
      headers: { authorization: "Koed-Device reader:secret" }
    });
    const outOfRange = await app.inject({
      method: "GET",
      url: `${scopedGrantUrl(fixture)}/page?representation=memory_events&direction=older&boundary=2&limit=1`,
      headers: { authorization: "Koed-Device reader:secret" }
    });

    expect(page.statusCode).toBe(200);
    expect(jsonBody<Record<string, unknown>>(page)).toMatchObject({
      sharedMemory: {
        sourcePage: { itemOffset: 0, itemCount: 1 },
        items: [
          {
            sourceId: sharedMemoryGrantScopedSourceId(
              fixture.ids.grant,
              fixture.ids.source
            )
          }
        ]
      }
    });
    expect(outOfRange.statusCode).toBe(409);
    await app.close();
  });

  it("keeps removed consent and materialization endpoints unavailable", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.alice);

    const wrongPreview = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/teams/${fixture.ids.teamA}/workspaces/${fixture.ids.workspaceA}/consents`,
      headers,
      payload: {
        ...capturedIntent(fixture, "memory_events", "snapshot"),
        consentId: fixture.ids.consent,
        logicalMemoryId: fixture.ids.logicalMemory,
        preview: { previewId: randomUUID(), previewHash: "b".repeat(64) },
        previewRevision: 1,
        mode: "snapshot",
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        authority: authority()
      }
    });
    const wrongPath = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/teams/${fixture.ids.teamB}/workspaces/${fixture.ids.workspaceA}/consents`,
      headers,
      payload: {
        ...capturedIntent(fixture, "memory_events", "snapshot"),
        consentId: fixture.ids.consent,
        logicalMemoryId: fixture.ids.logicalMemory,
        preview: { previewId: fixture.ids.preview, previewHash: hash },
        previewRevision: 1,
        mode: "snapshot",
        maximumFidelity: "memory_events",
        includeCuratedMemory: false,
        authority: authority()
      }
    });
    const wrongMaterializationPreview = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/representations/memory_events`,
      headers,
      payload: {
        mutationId: randomUUID(),
        consentId: fixture.ids.consent,
        expectedGrantVersion: 1,
        preview: { previewId: randomUUID(), previewHash: "b".repeat(64) }
      }
    });
    const wrongRepresentationBinding = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/representations/lcm_rollups`,
      headers,
      payload: {
        mutationId: randomUUID(),
        consentId: fixture.ids.consent,
        expectedGrantVersion: 1,
        preview: { previewId: fixture.ids.preview, previewHash: hash }
      }
    });

    expect([
      wrongPreview.statusCode,
      wrongPath.statusCode,
      wrongMaterializationPreview.statusCode,
      wrongRepresentationBinding.statusCode
    ]).toEqual([404, 404, 404, 404]);
    for (const response of [wrongPreview, wrongPath]) {
      expect(jsonBody<{ error: string }>(response).error).toBe("Not Found");
    }
    for (const response of [
      wrongMaterializationPreview,
      wrongRepresentationBinding
    ]) {
      expect(jsonBody<{ error: string }>(response).error).toBe("Not Found");
    }
    await app.close();
  });

  it("fails closed across Team and Workspace paths even when a repository mock returns data", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.bob);
    const wrongTeam = `${scopedGrantUrl(fixture).replace(
      fixture.ids.teamA,
      fixture.ids.teamB
    )}?representation=memory_events`;
    const wrongWorkspace = `${scopedGrantUrl(fixture).replace(
      fixture.ids.workspaceA,
      fixture.ids.workspaceB
    )}?representation=memory_events`;
    const wrongTeamIndex = workspaceGrantIndexUrl(fixture).replace(
      fixture.ids.teamA,
      fixture.ids.teamB
    );
    const wrongWorkspaceIndex = workspaceGrantIndexUrl(fixture).replace(
      fixture.ids.workspaceA,
      fixture.ids.workspaceB
    );

    expect(
      (await app.inject({ method: "GET", url: wrongTeam, headers })).statusCode
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: wrongWorkspace, headers }))
        .statusCode
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: wrongTeamIndex, headers }))
        .statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: wrongWorkspaceIndex,
          headers
        })
      ).statusCode
    ).toBe(403);
    await app.close();
  });

  it("returns a bounded metadata-only Workspace index", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const response = await app.inject({
      method: "GET",
      url: `${workspaceGrantIndexUrl(fixture)}?limit=1&offset=0`,
      headers: sessionHeaders(fixture.ids.bob)
    });

    expect(response.statusCode).toBe(200);
    expect(fixture.lastListInput).toEqual({
      teamId: fixture.ids.teamA,
      teamWorkspaceId: fixture.ids.workspaceA,
      limit: 1,
      offset: 0
    });
    const body = jsonBody<{
      shareGrants: Array<Record<string, unknown>>;
      pagination: {
        limit: number;
        offset: number;
        hasMore: boolean;
        nextOffset: number | null;
      };
    }>(response);
    expect(body.shareGrants).toHaveLength(1);
    const teamLogicalMemoryId = sharedMemoryGrantScopedSourceId(
      fixture.ids.grant,
      fixture.ids.logicalMemory
    );
    expect(body.shareGrants[0]).toEqual({
      id: fixture.ids.grant,
      title: "Shared Memory",
      logicalMemoryId: teamLogicalMemoryId,
      ownerDisplayName: "Alice",
      maximumFidelity: "memory_events",
      includeCuratedMemory: false,
      activeRepresentation: "memory_events",
      representationState: "available",
      representationSourceRevision: 1,
      representationUpdatedAt: iso,
      freshness: "fresh",
      lifecycle: "active",
      createdAt: iso,
      updatedAt: iso,
      companionScope: {
        scope: "team",
        kind: "shared_session_discussion",
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        logicalMemoryId: teamLogicalMemoryId,
        shareGrantId: fixture.ids.grant
      }
    });
    expect(body.pagination).toEqual({
      limit: 1,
      offset: 0,
      hasMore: false,
      nextOffset: null
    });
    for (const prohibited of [
      "must-not-leak",
      "encrypted-content-must-not-leak",
      "remoteReplicaId",
      "creatorAuthority",
      fixture.ids.alice,
      "ciphertext",
      fixture.ids.remoteReplica
    ]) {
      expect(response.body).not.toContain(prohibited);
    }
    expect(body.shareGrants[0]).not.toHaveProperty("content");
    await app.close();
  });

  it("rejects out-of-bounds Workspace index pagination before repository access", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const baseUrl = workspaceGrantIndexUrl(fixture);
    const headers = sessionHeaders(fixture.ids.bob);
    const invalidQueries = [
      "limit=0",
      `limit=${SHARED_MEMORY_WORKSPACE_INDEX_MAX_LIMIT + 1}`,
      "offset=-1",
      `offset=${SHARED_MEMORY_WORKSPACE_INDEX_MAX_OFFSET + 1}`,
      "limit=1.5",
      "unknown=1"
    ];

    for (const query of invalidQueries) {
      const response = await app.inject({
        method: "GET",
        url: `${baseUrl}?${query}`,
        headers
      });
      expect(response.statusCode).toBe(400);
    }
    expect(fixture.repositoryCalls).toBe(0);
    await app.close();
  });

  it("returns the repository-authorized sanitized read without exposing source bindings", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const headers = sessionHeaders(fixture.ids.bob);
    const url = scopedGrantUrl(fixture);

    const read = await app.inject({
      method: "GET",
      url: `${url}?representation=memory_events`,
      headers
    });
    const index = await app.inject({
      method: "GET",
      url: `${url}/items?representation=memory_events`,
      headers
    });
    const detail = await app.inject({
      method: "GET",
      url: `${url}/items/${sharedMemoryGrantScopedSourceId(
        fixture.ids.grant,
        fixture.ids.source
      )}?representation=memory_events`,
      headers
    });

    expect([read.statusCode, index.statusCode, detail.statusCode]).toEqual([
      200, 200, 200
    ]);
    for (const response of [read, index, detail]) {
      expect(response.body).toContain("shared_session_discussion");
      expect(response.body).not.toContain("raw-device-secret");
      expect(response.body).not.toContain("secret-value-with-enough-length");
      expect(response.body).not.toContain("remoteReplicaId");
      expect(response.body).not.toContain("ownerPrincipalId");
      expect(response.body).not.toContain("creatorAuthority");
      expect(response.body).not.toContain("provenanceHash");
      expect(response.body).not.toContain('"source":');
      expect(response.body).not.toContain('"sessionId":');
      expect(response.body).not.toContain('"noteId":');
      expect(response.body).not.toContain(fixture.ids.remoteReplica);
      expect(response.body).not.toContain(fixture.ids.logicalMemory);
      expect(response.body).not.toContain(fixture.ids.source);
    }
    expect(read.body).toContain("[SECRET]");
    expect(
      jsonBody<{ items: Array<{ content?: unknown }> }>(index).items[0]
    ).not.toHaveProperty("content");
    await app.close();
  });

  it("keeps cumulative lower-fidelity layers readable without substituting unavailable layers", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const readHeaders = sessionHeaders(fixture.ids.bob);
    const ownerHeaders = sessionHeaders(fixture.ids.alice);
    const eventUrl = `${scopedGrantUrl(fixture)}?representation=memory_events`;
    const leafUrl = `${scopedGrantUrl(fixture)}?representation=lcm_leaves`;
    const indexUrl = workspaceGrantIndexUrl(fixture);

    expect(
      (
        await app.inject({
          method: "GET",
          url: eventUrl,
          headers: readHeaders
        })
      ).statusCode
    ).toBe(200);
    expect(
      jsonBody<{ shareGrants: unknown[] }>(
        await app.inject({ method: "GET", url: indexUrl, headers: readHeaders })
      ).shareGrants
    ).toHaveLength(1);
    const downgrade = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/teams/${fixture.ids.teamA}/policy`,
      headers: ownerHeaders,
      payload: {
        mutationId: randomUUID(),
        expectedCurrentVersion: 1,
        maximumFidelity: "lcm_leaves",
        includeCuratedMemory: false
      }
    });
    expect(downgrade.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: eventUrl,
          headers: readHeaders
        })
      ).statusCode
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: leafUrl, headers: readHeaders }))
        .statusCode
    ).toBe(200);
    expect(
      jsonBody<{ shareGrants: unknown[] }>(
        await app.inject({ method: "GET", url: indexUrl, headers: readHeaders })
      ).shareGrants
    ).toHaveLength(1);

    fixture.restoreMaximumFidelity();
    const revoke = await app.inject({
      method: "POST",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/revoke`,
      headers: ownerHeaders,
      payload: {
        mutationId: randomUUID(),
        teamId: fixture.ids.teamA,
        teamWorkspaceId: fixture.ids.workspaceA,
        expectedGrantVersion: 1,
        reasonCode: "owner_revoked",
        authority: authority()
      }
    });
    expect(revoke.statusCode).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: leafUrl, headers: readHeaders }))
        .statusCode
    ).toBe(403);
    const revokedIndex = await app.inject({
      method: "GET",
      url: indexUrl,
      headers: readHeaders
    });
    expect(revokedIndex.statusCode).toBe(200);
    expect(
      jsonBody<{ shareGrants: unknown[] }>(revokedIndex).shareGrants
    ).toEqual([]);
    await app.close();
  });

  it("does not expose direct representation materialization", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const response = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/representations/lcm_leaves`,
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        mutationId: randomUUID(),
        consentId: fixture.ids.consent,
        expectedGrantVersion: 1,
        preview: { previewId: fixture.ids.lcmPreview, previewHash: hash }
      }
    });

    expect(response.statusCode).toBe(404);
    expect(fixture.repositoryCalls).toBe(0);
    await app.close();
  });

  it("does not expose direct materialization while privacy work is pending", async () => {
    const fixture = createFixture();
    const app = await buildTestServer(fixture);
    const response = await app.inject({
      method: "PUT",
      url: `/v1/shared-memory/share-grants/${fixture.ids.grant}/representations/memory_events`,
      headers: sessionHeaders(fixture.ids.alice),
      payload: {
        mutationId: randomUUID(),
        consentId: fixture.ids.consent,
        expectedGrantVersion: 1,
        preview: { previewId: fixture.ids.preview, previewHash: hash }
      }
    });

    expect(response.statusCode).toBe(404);
    expect(fixture.repositoryCalls).toBe(0);
    await app.close();
  });
});
