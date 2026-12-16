import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  prepareReferenceProduct,
  referenceSourceSha256,
  sourceSessionConversationItems,
  type BeamSourceSessions
} from "./product.js";

const fixture = vi.hoisted(() => ({
  requests: [] as { path: string; body: Record<string, unknown> }[],
  pending: [] as { sourceEventType: string }[],
  sessions: 0,
  event: 0,
  createPool: vi.fn(() => ({ query: vi.fn(), end: vi.fn() })),
  runLcmJobs: vi.fn(async () => ({ completed: 1 }))
}));

vi.mock("@koed-labs/db", () => ({
  createDbPool: fixture.createPool,
  runDbMigrations: vi.fn(),
  createMemorySourceRepository: () => ({
    createUser: async () => ({ id: "user" }),
    createApiToken: vi.fn(),
    listSourcesNeedingEmbeddings: async () => []
  })
}));
vi.mock("@koed-labs/shared", async (original) => ({
  ...(await original<object>()),
  createEnvelopeEncryptionProviderFromEnvironment: () => ({})
}));
vi.mock("@koed-labs/worker/embedding-workflow", () => ({
  createEmbeddingWorkflow: () => ({ embedSources: vi.fn() })
}));
vi.mock("../experience-replay/product-api-process.js", () => ({
  startProductApiProcess: async () => ({
    url: "http://127.0.0.1:4321",
    close: vi.fn(),
    request: async ({
      path,
      body
    }: {
      path: string;
      body: Record<string, unknown>;
    }) => {
      fixture.requests.push({ path, body });
      if (path === "/v1/sessions")
        return { session: { id: `session-${fixture.sessions++}` } };
      if (path === "/v1/memory/conversation-items") {
        fixture.pending.push(...(body.items as { sourceEventType: string }[]));
        return {};
      }
      const items = fixture.pending.splice(0);
      return {
        projection: {
          rawItemsProjected: items.length,
          memoryEventIds: items
            .filter((item) => item.sourceEventType !== "task_complete")
            .map(() => `event-${fixture.event++}`)
        }
      };
    }
  })
}));

const source = (): BeamSourceSessions => ({
  benchmarkId: "locomo",
  transformation: "source-date-speaker-framing-v1",
  sessions: [
    {
      id: "duplicate",
      dateLabel: "8 May 2023, 1:56 pm",
      messages: [
        {
          id: "duplicate",
          role: "user",
          content: "First",
          speakerId: "Caroline"
        },
        {
          id: "duplicate",
          role: "assistant",
          content: "Second",
          speakerId: "Melanie"
        }
      ]
    },
    {
      id: "duplicate",
      dateLabel: "7 May 2023",
      messages: [
        {
          id: "duplicate",
          role: "assistant",
          content: "Third",
          speakerId: "Caroline"
        }
      ]
    }
  ]
});
const options = () => ({
  directory: "/tmp/reference-test",
  environment: {
    DATABASE_URL: "postgres://localhost/test",
    EMBEDDING_SERVICE_URL: "http://localhost:8765",
    EMBEDDING_SERVICE_TOKEN: "test",
    KOED_EMBEDDING_MODEL_SHA256: "artifact"
  },
  sourceSessions: source(),
  runtimeDependencies: { runLcmJobs: fixture.runLcmJobs }
});

beforeEach(() => {
  fixture.requests.length = 0;
  fixture.pending.length = 0;
  fixture.sessions = 0;
  fixture.event = 0;
  vi.clearAllMocks();
});

describe("reference production import", () => {
  it("preserves source ordering, labels and roles with distinct positional identities and a synthetic clock", () => {
    const input = source();
    const first = sourceSessionConversationItems(
      input,
      0,
      "session-0",
      "project"
    );
    const second = sourceSessionConversationItems(
      input,
      1,
      "session-1",
      "project"
    );
    expect(first.map((item) => item.sourceEventType)).toEqual([
      "user_message",
      "agent_message",
      "task_complete"
    ]);
    expect(second.map((item) => item.sourceEventType)).toEqual([
      "agent_message",
      "task_complete"
    ]);
    expect(first[0]?.rawJson.payload.message).toContain("8 May 2023, 1:56 pm");
    expect(first[0]?.rawJson.payload.message).toContain(
      "Source speaker: Caroline\n[Source message]\nFirst"
    );
    expect(first[0]?.metadata).toMatchObject({
      originalDateLabel: "8 May 2023, 1:56 pm",
      sourceSpeakerId: "Caroline",
      syntheticTimestamp: true
    });
    expect(second[0]?.eventTime).toBe("2026-01-01T00:00:03.000Z");
    expect(
      new Set([...first, ...second].map((item) => item.idempotencyKey)).size
    ).toBe(5);
    expect(
      sourceSessionConversationItems(input, 1, "session-1", "project")
    ).toEqual(second);
  });

  it("creates distinct real API sessions and attests per-session Projection before one LCM pass", async () => {
    const product = await prepareReferenceProduct(options());
    try {
      const sessions = fixture.requests.filter(
        (request) => request.path === "/v1/sessions"
      );
      expect(sessions).toHaveLength(2);
      expect(sessions[0]?.body.externalSessionId).not.toBe(
        sessions[1]?.body.externalSessionId
      );
      expect(product.preparation).toMatchObject({
        sourceSessionCount: 2,
        sourceMessageCount: 3,
        sourceItemCount: 5,
        projectedRawItems: 5,
        syntheticControlCount: 2,
        projectedMessages: 3,
        sourceSessionMappings: [
          {
            position: 0,
            sourceSessionId: "duplicate",
            sessionId: "session-0",
            sourceMessageCount: 2,
            sourceItemCount: 3,
            projectedEventIds: ["event-0", "event-1"]
          },
          {
            position: 1,
            sourceSessionId: "duplicate",
            sessionId: "session-1",
            sourceMessageCount: 1,
            sourceItemCount: 2,
            projectedEventIds: ["event-2"]
          }
        ]
      });
      expect(fixture.runLcmJobs).toHaveBeenCalledTimes(1);
      expect(fixture.runLcmJobs).toHaveBeenCalledWith(
        expect.objectContaining({
          scheduledEventIds: ["event-0", "event-1", "event-2"]
        })
      );
      expect(product.state.historySha256).toBe(referenceSourceSha256(source()));
    } finally {
      await product.close();
    }
  });

  it("binds dump restoration to the full source sessions and transformation before creating a database", async () => {
    const product = await prepareReferenceProduct(options());
    await product.close();
    for (const change of [
      (input: BeamSourceSessions) => {
        input.transformation = "different";
      },
      (input: BeamSourceSessions) => {
        input.sessions[0]!.dateLabel = "different";
      },
      (input: BeamSourceSessions) => {
        input.sessions[0]!.messages[0]!.speakerId = "different";
      },
      (input: BeamSourceSessions) => {
        input.sessions.reverse();
      }
    ]) {
      const next = options();
      change(next.sourceSessions);
      const restoreDatabase = vi.fn();
      fixture.createPool.mockClear();
      await expect(
        prepareReferenceProduct({
          ...next,
          restore: { state: product.state, restoreDatabase }
        })
      ).rejects.toThrow("does not match history");
      expect(restoreDatabase).not.toHaveBeenCalled();
      expect(fixture.createPool).not.toHaveBeenCalled();
    }
  });

  it("restores matching session state without replaying source messages or LCM", async () => {
    const original = await prepareReferenceProduct(options());
    await original.close();
    fixture.requests.length = 0;
    fixture.runLcmJobs.mockClear();
    const restoreDatabase = vi.fn(async () => undefined);
    const restored = await prepareReferenceProduct({
      ...options(),
      restore: { state: original.state, restoreDatabase }
    });
    try {
      expect(restoreDatabase).toHaveBeenCalledWith(restored.databaseUrl);
      expect(fixture.requests).toEqual([]);
      expect(fixture.runLcmJobs).not.toHaveBeenCalled();
      expect(restored.state.historySha256).toBe(original.state.historySha256);
      expect(restored.preparation).toMatchObject({
        restoredFromDump: true,
        sourceSessionMappings: original.preparation.sourceSessionMappings
      });
      expect(restored.state.projectId).toBe(original.state.projectId);
    } finally {
      await restored.close();
    }
  });
});
