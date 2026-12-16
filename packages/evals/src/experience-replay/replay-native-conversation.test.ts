import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createReplayNativeConversationRegistrar } from "./replay-native-conversation.js";
import type {
  ProductApiJson,
  ProductApiRequest
} from "./product-api-process.js";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const sourceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const sourceNativeId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const native = {
  externalSessionId: "01a1d6ca-037e-7283-969c-e80d7a227087",
  sourceRuntime: "codex-cli" as const
};

const fixture = () => {
  type Session = {
    id: string;
    ownerUserId: string;
    visibility: "personal";
    externalSessionId: string;
    sourceRuntime: string;
    metadata: Record<string, ProductApiJson>;
  };
  const source: Session = {
    id: sourceId,
    ownerUserId: owner,
    visibility: "personal",
    externalSessionId: sourceNativeId,
    sourceRuntime: "codex-cli",
    metadata: { sourceKind: "benchmark_normalized_import" }
  };
  const sessions = new Map<string, Session>([[sourceId, source]]);
  const membership = new Map<string, string[]>([[sourceId, [projectId]]]);
  let version = 1;
  const request = vi.fn(
    async (input: ProductApiRequest): Promise<ProductApiJson> => {
      expect(input.headers?.authorization).toBe("Bearer fixture-token");
      const body = (input.body ?? {}) as Record<string, ProductApiJson>;
      if (input.path === "/v1/access/check") return { user: { id: owner } };
      if (input.method === "GET" && input.path.startsWith("/v1/sessions/")) {
        const session = sessions.get(input.path.split("/").at(-1)!);
        if (!session) throw new Error("Koed API returned HTTP 404");
        return { session };
      }
      if (input.path === "/v1/personal/projects/resolve-recall") {
        const session = [...sessions.values()].find(
          (row) =>
            row.externalSessionId === body.externalSessionId &&
            row.sourceRuntime === body.sourceRuntime
        );
        if (!session) throw new Error("Koed API returned HTTP 404");
        const projects = membership.get(session.id);
        if (!projects) throw new Error("Koed API returned HTTP 409");
        return {
          sessionId: session.id,
          target: {
            kind: "projects",
            callerSessionId: session.id,
            projects: projects.map((id) => ({
              ownerUserId: owner,
              projectId: id
            }))
          }
        };
      }
      if (input.method === "POST" && input.path === "/v1/sessions") {
        expect(body.createOnly).toBe(true);
        if (
          [...sessions.values()].some(
            (row) => row.externalSessionId === body.externalSessionId
          )
        )
          throw new Error("Koed API returned HTTP 409");
        const session: Session = {
          id: randomUUID(),
          ownerUserId: owner,
          visibility: "personal",
          externalSessionId: String(body.externalSessionId),
          sourceRuntime: String(body.sourceRuntime),
          metadata: body.metadata as Record<string, ProductApiJson>
        };
        sessions.set(session.id, session);
        return { session };
      }
      if (input.path === `/v1/personal/projects/${projectId}/memberships`) {
        if (input.method === "GET") return { project: { projectId, version } };
        expect(body.expectedVersion).toBe(version);
        membership.set(String(body.sessionId), [projectId]);
        return { project: { projectId, version: ++version } };
      }
      throw new Error(
        `Unexpected fixture API request ${input.method} ${input.path}`
      );
    }
  );
  const options = {
    api: { request },
    authorization: "Bearer fixture-token",
    ownerUserId: owner,
    canonicalProjectId: projectId,
    projectId: "synthetic-group",
    projectCwd: "/fixture/replay",
    cloneId: "clone-one",
    historicalSessionIds: [sourceId],
    expectedHistoricalSessionCount: 1
  };
  return { options, request, source, sessions, membership };
};

describe("native replay Conversation registration", () => {
  it("single-flights each native ID, independently registers child threads, and preserves archived sources", async () => {
    const f = fixture();
    const original = structuredClone(f.source);
    const register = createReplayNativeConversationRegistrar(f.options);
    const first = register(native);
    expect(register(native)).toBe(first);
    const child = { ...native, externalSessionId: randomUUID() };
    expect(await Promise.all([first, register(child)])).toEqual([
      native,
      child
    ]);
    expect(await register(native)).toEqual(native);
    const admitted = f.request.mock.calls.filter(
      ([input]) => input.method === "POST" && input.path === "/v1/sessions"
    );
    expect(admitted).toHaveLength(2);
    expect(f.sessions.size).toBe(3);
    expect(f.sessions.get(sourceId)).toEqual(original);
    for (const reference of [native, child]) {
      const session = [...f.sessions.values()].find(
        (row) => row.externalSessionId === reference.externalSessionId
      )!;
      expect(session.id).not.toBe(sourceId);
      expect(f.membership.get(session.id)).toEqual([projectId]);
      expect(session.metadata).toMatchObject({
        sourceKind: "benchmark_replay_native_caller",
        benchmarkContextMapping: {
          relation: "synthetic_replay_grouping",
          historicalSourceFolderClaimed: false
        }
      });
    }
  });

  it.each([sourceId, sourceNativeId, sourceNativeId.toUpperCase()])(
    "rejects protected source identity %s before any mutation",
    async (externalSessionId) => {
      const f = fixture();
      const register = createReplayNativeConversationRegistrar(f.options);
      await expect(register({ ...native, externalSessionId })).rejects.toThrow(
        "cannot reuse"
      );
      expect(
        f.request.mock.calls.some(([input]) => input.method === "POST")
      ).toBe(false);
      expect(f.sessions.size).toBe(1);
    }
  );

  it("rejects another API owner before admitting or organizing a Conversation", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce({ user: { id: randomUUID() } });
    await expect(
      createReplayNativeConversationRegistrar(f.options)(native)
    ).rejects.toThrow("another User");
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.sessions.size).toBe(1);
  });

  it("does not adopt an existing owner-bound native Conversation", async () => {
    const f = fixture();
    const id = randomUUID();
    f.sessions.set(id, {
      ...f.source,
      id,
      externalSessionId: native.externalSessionId
    });
    f.membership.set(id, [projectId]);
    await expect(
      createReplayNativeConversationRegistrar(f.options)(native)
    ).rejects.toThrow("cannot adopt");
    expect(f.sessions.get(id)?.metadata).toEqual(f.source.metadata);
  });

  it("fails closed on pending/unavailable native membership and on broader final resolution", async () => {
    const f = fixture();
    const id = randomUUID();
    f.sessions.set(id, {
      ...f.source,
      id,
      externalSessionId: native.externalSessionId
    });
    const register = createReplayNativeConversationRegistrar(f.options);
    await expect(register(native)).rejects.toThrow("cannot adopt");
    expect(f.sessions.size).toBe(2);
    const other = fixture();
    const request = other.request.getMockImplementation()!;
    other.request.mockImplementation(async (input) => {
      const result = await request(input);
      if (input.path === "/v1/personal/projects/resolve-recall") {
        const value = result as {
          sessionId: string;
          target: {
            kind: string;
            callerSessionId: string;
            projects: Array<{ ownerUserId: string; projectId: string }>;
          };
        };
        value.target.projects.push({
          ownerUserId: owner,
          projectId: randomUUID()
        });
      }
      return result;
    });
    await expect(
      createReplayNativeConversationRegistrar(other.options)(native)
    ).rejects.toThrow("outside its fixed Project");
  });

  it("requires complete frozen Conversation protection and valid native references", async () => {
    const f = fixture();
    expect(() =>
      createReplayNativeConversationRegistrar({
        ...f.options,
        expectedHistoricalSessionCount: 2
      })
    ).toThrow("every frozen");
    const register = createReplayNativeConversationRegistrar(f.options);
    expect(() =>
      register({ ...native, externalSessionId: "fabricated-alias" })
    ).toThrow();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("rejects a Session response with different replay provenance before granting membership", async () => {
    const f = fixture();
    const request = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (input) => {
      const result = await request(input);
      if (input.path === "/v1/sessions" && input.method === "POST") {
        const returned = result as {
          session: { metadata: Record<string, ProductApiJson> };
        };
        returned.session.metadata.benchmarkContextMapping = {
          relation: "synthetic_replay_grouping",
          historicalSourceFolderClaimed: false,
          cloneId: "another-trial",
          canonicalProjectId: projectId,
          nativeConversationId: native.externalSessionId
        };
      }
      return result;
    });
    await expect(
      createReplayNativeConversationRegistrar(f.options)(native)
    ).rejects.toThrow("different Conversation");
    expect([...f.membership.keys()]).toEqual([sourceId]);
  });
});
