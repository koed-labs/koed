import { createHash } from "node:crypto";
import {
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter,
  antigravitySourceIdentity
} from "@koed-labs/shared";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { ApiRouteContext } from "../server/context.js";
import { registerConversationSourceJournalRoutes } from "./conversation-source-journal-routes.js";

const artifactId = "5b3a4444-e0e3-4bca-93a3-18b5980ee033";
const sessionId = "65c86fa9-7eef-437c-b789-04bbad1a0199";
const externalSessionId = "39bdf04f-2008-4129-a62b-256e1a05ac52";
const folder = "/projects/known-folder";
const bytes = Buffer.from('{"content":"Synthetic capture payload"}\n');
const digest = createHash("sha256").update(bytes).digest("hex");

const registerPayload = {
  sourceSession: {
    externalSessionId,
    sourceRuntime: "antigravity-cli",
    captureMethod: "api",
    cwd: folder,
    idempotencyKey: externalSessionId,
    metadata: {}
  },
  sourceKind: "antigravity",
  externalSessionId,
  sourceFingerprint: createHash("sha256")
    .update(
      antigravitySourceIdentity(
        antigravityCliSourceAdapter,
        externalSessionId,
        folder
      )
    )
    .digest("hex"),
  artifactFormat: "antigravity_cli_transcript_jsonl",
  artifactFormatVersion: 1,
  journalStartOffset: 0,
  journalStartLine: 0,
  liveStartOffset: 0,
  liveStartLine: 0,
  currentSourceLength: bytes.length,
  sourceCreatedAt: "2026-12-01T10:02:32.000Z",
  redactedSourceLabel: "transcript.jsonl"
};

const sourceFor = (
  adapter:
    | typeof antigravityAppSourceAdapter
    | typeof antigravityCliSourceAdapter,
  cwd?: string,
  workspacePaths?: string[]
) => ({
  ...registerPayload,
  sourceKind: adapter.sourceKind,
  artifactFormat: adapter.artifactFormat,
  sourceFingerprint: createHash("sha256")
    .update(
      antigravitySourceIdentity(adapter, externalSessionId, cwd, workspacePaths)
    )
    .digest("hex"),
  sourceSession: {
    ...registerPayload.sourceSession,
    sourceRuntime: adapter.sourceRuntime,
    cwd,
    metadata: workspacePaths
      ? {
          [adapter === antigravityAppSourceAdapter
            ? "antigravityAppWorkspacePaths"
            : "antigravityWorkspacePaths"]: workspacePaths
        }
      : {}
  }
});

const buildApp = ({
  existing = false,
  paused = false,
  blockedFolder,
  source = registerPayload
}: {
  existing?: boolean;
  paused?: boolean;
  blockedFolder?: string;
  source?: ReturnType<typeof sourceFor> | typeof registerPayload;
} = {}) => {
  const repository = {
    getConversationSourceArtifactByProviderIdentity: vi.fn().mockResolvedValue(
      existing
        ? {
            id: artifactId,
            sessionId,
            externalSessionId,
            sourceFingerprint: source.sourceFingerprint
          }
        : null
    ),
    getConversationSourceArtifact: vi.fn().mockResolvedValue({
      id: artifactId,
      sessionId,
      sourceKind: source.sourceKind,
      sourceFingerprint: source.sourceFingerprint,
      externalSessionId
    }),
    getCapturedSession: vi.fn().mockResolvedValue({
      id: sessionId,
      cwd: source.sourceSession.cwd,
      metadata: source.sourceSession.metadata
    }),
    createCapturedSession: vi.fn(),
    ensureConversationSourceArtifactForCapturedSession: vi.fn()
  };
  const resolveCapturePolicyForRequest = vi.fn(
    async (_repo, _actor, input: { projectId?: string }) => ({
      captureState:
        blockedFolder && input.projectId === blockedFolder
          ? "disabled"
          : "enabled",
      paused
    })
  );
  const put = vi.fn();
  const app = Fastify();
  registerConversationSourceJournalRoutes(
    app,
    {
      config: { deploymentProfile: "local_personal" },
      rateLimit: { sourceJournal: async () => {} },
      auth: { authenticateApiToken: async () => ({ id: "owner" }) },
      requireRepository: () => repository,
      capture: {
        resolveCapturePolicyForRequest,
        rejectUnsupportedCapturePolicy: vi.fn()
      }
    } as unknown as ApiRouteContext,
    { provider: "filesystem", put, read: vi.fn() }
  );
  return { app, repository, resolveCapturePolicyForRequest, put };
};

describe("local Antigravity source Capture Policy", () => {
  it("applies Conversation and global Policy to a no-Folder App Conversation", async () => {
    const { app, repository, resolveCapturePolicyForRequest } = buildApp({
      paused: true
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/conversation-source-artifacts",
        payload: sourceFor(antigravityAppSourceAdapter)
      });
      expect(response.statusCode).toBe(409);
      expect(resolveCapturePolicyForRequest).toHaveBeenCalledExactlyOnceWith(
        repository,
        { userId: "owner" },
        { projectId: undefined, threadId: externalSessionId }
      );
      expect(repository.createCapturedSession).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([antigravityAppSourceAdapter, antigravityCliSourceAdapter])(
    "$sourceRuntime blocks both registration and append when any mounted Folder is disabled",
    async (adapter) => {
      const secondary = "/projects/secondary";
      const source = sourceFor(adapter, folder, [folder, secondary]);
      const { app, repository, resolveCapturePolicyForRequest, put } = buildApp(
        {
          source,
          blockedFolder: secondary
        }
      );
      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/conversation-source-artifacts",
          payload: source
        });
        expect(response.statusCode).toBe(409);
        const append = await app.inject({
          method: "POST",
          url: `/v1/conversation-source-artifacts/${artifactId}/segments`,
          payload: {
            expectedProviderOffset: 0,
            expectedProviderLine: 0,
            sourceEndOffset: bytes.length,
            sourceEndLine: 1,
            plaintextDigest: digest,
            plaintextSize: bytes.length,
            bytesBase64: bytes.toString("base64"),
            currentSourceLength: bytes.length
          }
        });
        expect(append.statusCode).toBe(409);
        expect(
          resolveCapturePolicyForRequest.mock.calls.map(
            ([, , scope]) => scope.projectId
          )
        ).toEqual([folder, secondary, undefined, folder, secondary]);
        expect(repository.createCapturedSession).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        // Scope metadata remains bound to the registered journal identity.
        repository.getCapturedSession.mockResolvedValueOnce({
          id: sessionId,
          cwd: folder,
          metadata: {}
        });
        const mismatched = await app.inject({
          method: "POST",
          url: `/v1/conversation-source-artifacts/${artifactId}/segments`,
          payload: {
            expectedProviderOffset: 0,
            expectedProviderLine: 0,
            sourceEndOffset: bytes.length,
            sourceEndLine: 1,
            plaintextDigest: digest,
            plaintextSize: bytes.length,
            bytesBase64: bytes.toString("base64"),
            currentSourceLength: bytes.length
          }
        });
        expect(mismatched.statusCode).toBe(409);
        expect(put).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  );

  it("blocks registration and append for a paused Folder", async () => {
    const { app, repository, resolveCapturePolicyForRequest, put } = buildApp({
      paused: true
    });
    try {
      const registration = await app.inject({
        method: "POST",
        url: "/v1/conversation-source-artifacts",
        payload: registerPayload
      });
      expect(registration.statusCode).toBe(409);
      expect(resolveCapturePolicyForRequest).toHaveBeenNthCalledWith(
        1,
        repository,
        { userId: "owner" },
        { projectId: folder, threadId: externalSessionId }
      );
      const append = await app.inject({
        method: "POST",
        url: `/v1/conversation-source-artifacts/${artifactId}/segments`,
        payload: {
          expectedProviderOffset: 0,
          expectedProviderLine: 0,
          sourceEndOffset: bytes.length,
          sourceEndLine: 1,
          plaintextDigest: digest,
          plaintextSize: bytes.length,
          bytesBase64: bytes.toString("base64"),
          currentSourceLength: bytes.length
        }
      });
      expect(append.statusCode).toBe(409);
      expect(resolveCapturePolicyForRequest).toHaveBeenNthCalledWith(
        2,
        repository,
        { userId: "owner" },
        { sessionId, threadId: externalSessionId }
      );
      expect(
        repository.ensureConversationSourceArtifactForCapturedSession
      ).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("keeps a registered Conversation bound to its original Folder", async () => {
    const { app, repository } = buildApp({ existing: true });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/conversation-source-artifacts",
        payload: {
          ...registerPayload,
          sourceSession: {
            ...registerPayload.sourceSession,
            cwd: "/projects/different-folder"
          }
        }
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().message).toBe("Antigravity source Folder changed");
      expect(repository.createCapturedSession).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
