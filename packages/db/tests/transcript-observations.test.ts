import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "../src/index.js";
import { parsePiSessionJournalBytes } from "../../mcp-server/src/pi-session-parser.js";
import { parseClaudeTranscriptJournalBytes } from "../../mcp-server/src/claude-transcript-parser.js";

const databaseUrl = process.env.DATABASE_URL;
describe.skipIf(!databaseUrl)("native transcript outcomes and usage", () => {
  const pool = createDbPool({ connectionString: databaseUrl });
  beforeAll(() => runDbMigrations(pool), 60000);
  afterAll(() => pool.end());
  it.each(["pi", "claude-code"] as const)(
    "seals %s failures and counts each response once on replay",
    async (provider) => {
      const repo = createMemorySourceRepository(pool);
      const owner = await repo.createUser({
        email: randomUUID() + "@example.test"
      });
      const actor = { userId: owner.id };
      const externalSessionId = randomUUID();
      const session = await repo.createCapturedSession(actor, {
        externalSessionId,
        sourceRuntime: provider,
        sourceKind: provider,
        captureMethod: "api"
      });
      const pi = provider === "pi";
      const timestamp = new Date().toISOString();
      const usage = pi
        ? { input: 4, cacheRead: 2, cacheWrite: 1, output: 5, totalTokens: 12 }
        : {
            input_tokens: 4,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 1,
            output_tokens: 5
          };
      const assistant = {
        role: "assistant",
        model: "fixture",
        usage,
        ...(pi
          ? { responseId: "a", stopReason: "toolUse" }
          : { id: "a", stop_reason: "tool_use" }),
        content: [
          { type: "text", text: "Checking" },
          { type: "text", text: "the result" }
        ]
      };
      const native = [
        { role: "user", content: [{ type: "text", text: "A request" }] },
        assistant,
        { ...assistant, content: [{ type: "text", text: "Retry snapshot" }] },
        pi
          ? {
              role: "toolResult",
              toolCallId: "tool",
              toolName: "bash",
              isError: true,
              content: [{ type: "text", text: "failed" }]
            }
          : {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool",
                  is_error: true,
                  content: "failed"
                }
              ]
            },
        {
          role: "assistant",
          content: [],
          ...(pi ? { stopReason: "error" } : { stop_reason: "error" })
        }
      ].map((message, index) => ({
        timestamp,
        message,
        ...(pi
          ? {
              type: "message",
              id: "p" + index,
              parentId: index ? "p" + (index - 1) : null
            }
          : { type: message.role, uuid: randomUUID() })
      }));
      const input = {
        bytes: Buffer.from(
          native.map((r) => JSON.stringify(r) + "\n").join("")
        ),
        absoluteStartOffset: 0,
        lineIndexOffset: 0,
        sessionId: session.id,
        externalSessionId,
        sourceFingerprint: "a".repeat(64)
      };
      const parsed = pi
        ? parsePiSessionJournalBytes(input)
        : parseClaudeTranscriptJournalBytes({
            ...input,
            sourceTransport: "historical_import"
          });
      const items = parsed.items.map((item) => ({
        ...item,
        projectionStatus: "pending" as const
      }));
      for (let i = 0; i < 2; i++) {
        await repo.createConversationItems(actor, { items });
        const result = await repo.projectPendingConversationItems(actor, {
          limit: 30
        });
        expect(result.rawItemsWaitingForAgentSeal).toBe(0);
      }
      const stored = await pool.query<{
        metadata: Record<string, unknown>;
        raw_text: string | null;
      }>(
        "select metadata,raw_text from conversation_items where session_id=$1 order by source_sequence",
        [session.id]
      );
      expect(stored.rows.at(-1)).toMatchObject({
        metadata: { semanticControl: "turn_completed", turnOutcome: "failed" },
        raw_text: null
      });
      expect(
        stored.rows.filter((r) => r.metadata.semanticControl)
      ).toHaveLength(1);
      const tools = await pool.query(
        "select status from tool_events where session_id=$1",
        [session.id]
      );
      expect(tools.rows).toEqual([{ status: "failed" }]);
      const recorded = await pool.query(
        "select input_tokens,cached_input_tokens,output_tokens,total_tokens,usage_source,model from workflow_token_usage where session_id=$1",
        [session.id]
      );
      expect(recorded.rows).toEqual([
        {
          input_tokens: 7,
          cached_input_tokens: 2,
          output_tokens: 5,
          total_tokens: 12,
          usage_source: "transcript",
          model: "fixture"
        }
      ]);
    }
  );
});
