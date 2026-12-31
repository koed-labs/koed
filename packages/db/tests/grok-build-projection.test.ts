import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  floatingKinActivitySchema,
  grokBuildSourceAdapters,
  isPrivacyMaterializationSourceAdapter,
  isSupportedAiClientSourceAdapter
} from "@koed-labs/shared";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "../src/index.js";
import { grokBuildExternalSessionId } from "../../mcp-server/src/grok-build-events.js";
import { grokBuildItems } from "../../mcp-server/src/grok-build-items.js";
import { parseGrokBuildTurn } from "../../mcp-server/src/grok-build-transcript.js";
import {
  deviceInstanceId,
  exampleTurn,
  first,
  prompt,
  reply,
  session
} from "../../mcp-server/tests/grok-build-fixtures.js";

const databaseUrl = process.env.DATABASE_URL;
describe.skipIf(!databaseUrl)("Grok Build live sources", () => {
  const pool = createDbPool({ connectionString: databaseUrl });
  beforeAll(() => runDbMigrations(pool), 60_000);
  afterAll(() => pool.end());
  it("inserts a full 1,000-item Grok Build turn in a single transaction", async () => {
    const repo = createMemorySourceRepository(pool);
    const owner = await repo.createUser({
      email: randomUUID() + "@example.test"
    });
    const actor = { userId: owner.id };
    const externalSessionId = randomUUID();
    const captured = await repo.createCapturedSession(actor, {
      externalSessionId,
      captureMethod: "api",
      sourceKind: "grok-build-cli",
      sourceRuntime: "grok-build-cli"
    });
    const turn = parseGrokBuildTurn("cli", exampleTurn(false))!;
    const items = grokBuildItems({
      installation: "cli",
      sessionId: captured.id,
      externalSessionId,
      turnId: first,
      sourceFingerprint: "1".repeat(64),
      observedAt: new Date().toISOString(),
      lineIndexOffset: 0,
      turn: {
        ...turn,
        tools: Array.from({ length: 998 }, (_, block) => ({
          ...turn.tools[0]!,
          block
        }))
      }
    });
    const saved = await repo.createConversationItems(actor, {
      items,
      atomicTurn: true
    });
    expect(saved).toHaveLength(1000);
    const result = await pool.query<{ transactions: number }>(
      "select count(distinct xmin::text)::int as transactions from conversation_item_observations where session_id=$1",
      [captured.id]
    );
    expect(result.rows[0]?.transactions).toBe(1);
  }, 30000);

  it.each(["cli", "desktop"] as const)(
    "keeps %s local and projects the request and agent turn with tools once",
    async (installation) => {
      const source = grokBuildSourceAdapters[installation];
      expect(isSupportedAiClientSourceAdapter(source)).toBe(false);
      expect(isPrivacyMaterializationSourceAdapter(source)).toBe(false);
      const repo = createMemorySourceRepository(pool);
      const user = await repo.createUser({
        email: randomUUID() + "@example.test"
      });
      const actor = { userId: user.id };
      const externalSessionId = grokBuildExternalSessionId({
        installation,
        sessionId: session,
        deviceInstanceId,
        profile: "/example/profile"
      });
      const sourceFingerprint = "1".repeat(64);
      const captured = await repo.createCapturedSession(actor, {
        externalSessionId,
        captureMethod: "api",
        sourceKind: source.sourceKind,
        sourceRuntime: source.sourceRuntime,
        sourceFingerprint,
        metadata: { sourceAdapterVersion: source.sourceAdapterVersion }
      });
      const bytes = exampleTurn(installation === "desktop");
      const observedAt = new Date().toISOString();
      const input = {
        ...source,
        sessionId: captured.id,
        externalSessionId,
        sourceFingerprint,
        logicalSourceId: randomUUID(),
        sourceGenerationId: randomUUID(),
        replicaRole: "origin_local" as const,
        journalStartOffset: 0,
        journalStartLine: 0,
        liveStartOffset: 0,
        liveStartLine: 0,
        currentSourceLength: bytes.length,
        sourceCreatedAt: observedAt,
        storageProvider: "filesystem",
        storagePrefix: randomUUID(),
        originDeploymentId: randomUUID(),
        originDeviceId: deviceInstanceId,
        originKeyId: randomUUID(),
        originPublicKey: Buffer.alloc(32, 7).toString("base64url"),
        redactedSourceLabel: "Synthetic"
      };
      for (const change of [
        { replicaRole: "peer_personal" as const },
        { replicaRole: "hosted_personal" as const },
        { liveStartOffset: 4 },
        { artifactFormat: "codex_rollout_jsonl" },
        { sourceRuntime: "codex" as const },
        { externalSessionId: session }
      ]) {
        await expect(
          repo.ensureConversationSourceArtifact(actor, { ...input, ...change })
        ).rejects.toMatchObject({ statusCode: 409 });
      }
      await expect(
        repo.ensureConversationSourceArtifact({ userId: randomUUID() }, input)
      ).rejects.toMatchObject({ statusCode: 404 });
      const artifact = await repo.ensureConversationSourceArtifact(
        actor,
        input
      );
      expect(artifact).toMatchObject(source);
      await expect(
        repo.enqueueConversationSourceGenerationRegistration(actor, {
          artifactId: artifact.id,
          targetUpstreamId: "example",
          mode: "hosted_personal"
        })
      ).rejects.toMatchObject({ statusCode: 409 });
      const turn = parseGrokBuildTurn(installation, bytes)!;
      const items = grokBuildItems({
        installation,
        sessionId: captured.id,
        externalSessionId,
        turnId: first,
        sourceFingerprint,
        observedAt,
        lineIndexOffset: 0,
        turn
      });
      for (const count of [2, 0]) {
        await repo.createConversationItems(actor, { items });
        const projected = await repo.projectPendingConversationItems(actor, {
          limit: 10
        });
        expect(projected.rawItemsWaitingForAgentSeal).toBe(0);
        expect(projected.memoryEventsCreated).toBe(count);
      }
      const events = await repo.listLcmGraphEvents(actor, {
        sessionId: captured.id,
        threadId: externalSessionId,
        includeContent: true
      });
      expect(events).toHaveLength(3);
      const messages = events.filter((e) => e.actor !== "tool");
      expect(messages).toHaveLength(2);
      expect(events.find((e) => e.actor === "tool")?.content).toContain(
        "test_fact"
      );
      expect(messages.map((event) => event.content).sort()).toEqual(
        [prompt, reply].sort()
      );
      const memory = await pool.query<{ body: string }>(
        "select payload->>'content' as body from memory_events where session_id=$1 and payload->>'actor'='agent' and include_in_lcm and include_in_embedding",
        [captured.id]
      );
      expect(memory.rows).toHaveLength(1);
      const agent = memory.rows[0]?.body;
      expect(agent).toContain("Tool call: test_fact");
      expect(agent).toContain("tool only");
      expect(agent).not.toContain("Intermediate update");
      expect(agent).toContain(reply);
      const tools = await pool.query(
        "select tool_name,tool_input,tool_response,presentation_mode from tool_events where session_id=$1",
        [captured.id]
      );
      expect(tools.rows).toEqual([
        {
          tool_name: "test_fact",
          tool_input: { detail: "tool only" },
          tool_response: null,
          presentation_mode: "collapsed"
        }
      ]);
      for (const event of messages)
        expect(event).toMatchObject({
          sourceRuntime: source.sourceRuntime,
          metadata: { providerTurnId: first }
        });
      const activity = floatingKinActivitySchema.parse(
        await repo.getFloatingKinActivity(actor)
      );
      expect(activity.conversations).toMatchObject([
        { sessionId: captured.id, client: source.sourceRuntime, turn: "idle" }
      ]);
      const request = {
        action: "conversation" as const,
        sessionId: captured.id
      };
      const evidence = await repo.getFloatingKinEvidence(actor, request);
      expect(evidence.items.map((item) => item.text).sort()).toEqual(
        [prompt, reply].sort()
      );
      expect(evidence.items.every((item) => item.kind === "memory_event")).toBe(
        true
      );
      expect(
        (await repo.getFloatingKinEvidence({ userId: randomUUID() }, request))
          .items
      ).toEqual([]);
      const rules = await pool.query(
        `select p.transcript_type from projection_policy_rules p join conversation_presentation_policy_rules c using (source_kind,source_adapter_version)
 where p.source_kind=$1 and p.source_adapter_version=$2 and c.item_type=p.transcript_type and p.create_memory_event and p.include_in_embedding and p.include_in_lcm and c.presentation_mode='expanded' and c.renderer_kind='message' order by 1`,
        [source.sourceKind, source.sourceAdapterVersion]
      );
      expect(rules.rows).toEqual([
        { transcript_type: "agent_message" },
        { transcript_type: "user_message" }
      ]);
    }
  );
});
