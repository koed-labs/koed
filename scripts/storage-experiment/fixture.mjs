import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { extractTranscriptSessionMetadata } from "../../packages/mcp-server/dist/codex-transcript-parser.js";
const hash = (value) => createHash("sha256").update(value).digest("hex");
export function fixtureRequest(client, fixture, file) {
  const lines = 96;
  const id = "12345678-0000-4000-8000-" + String(fixture).padStart(12, "0"),
    cwd = "/fixture/project",
    rows = [];
  const add = (type, payload) =>
    rows.push({
      ...(fixture ? { ordinal: rows.length } : {}),
      timestamp: new Date(
        Date.UTC(2026, 9, 1) + fixture * 1000000 + rows.length * 1000
      ).toISOString(),
      type,
      payload
    });
  // Paginated history also has response observations without a canonical item.
  add("session_meta", {
    id,
    cwd,
    ...(fixture ? { history_mode: "paginated" } : {})
  });
  for (let t = 0; t < 6; t++) {
    const turn_id = "turn-" + fixture + "-" + t;
    const event = (payload) => add("event_msg", { turn_id, ...payload });
    event({ type: "task_started" });
    event({
      type: "user_message",
      message: "Review the result of fixture " + turn_id
    });
    for (let j = 0; j < 4; j++) {
      const call_id = turn_id + "-" + j;
      const output = Array.from({ length: lines }, (_, i) =>
        j % 2
          ? hash(call_id + i)
          : "test " +
            i +
            " completed, fixture " +
            call_id +
            ": expected 200, received 200"
      ).join("\n");
      add("response_item", {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "pnpm test", fixture: call_id }),
        call_id
      });
      add("response_item", {
        type: "function_call_output",
        call_id,
        output
      });
    }
    event({ type: "agent_message", message: "Completed " + turn_id });
    event({ type: "task_complete" });
  }
  const data = Buffer.from(rows.map((r) => JSON.stringify(r) + "\n").join(""));

  writeFileSync(file, data, { mode: 0o600, flag: "wx" });
  const request = {
    client,
    sourceSession: {
      externalSessionId: id,
      idempotencyKey: "fixture-thread:" + id,
      sourceRuntime: "codex-cli",
      captureMethod: "api",
      cwd,
      metadata: { threadKind: "conversation" }
    },
    sourceSessionId: id,
    transcriptPath: file,
    redactedSourceLabel: "rollout.jsonl",
    context: extractTranscriptSessionMetadata(rows),
    maxBytesPerBatch: 1000000,
    liveStartOffset: 0,
    liveStartLine: 0
  };
  return { request, data };
}
export async function embed(repo, sources) {
  for (const source of sources) {
    // Full-entropy sizing control, not retrieval quality or actual inference.
    const data = createHash("shake256", { outputLength: 4096 })
      .update(source.text)
      .digest();
    const vector = Array.from(
      { length: 1024 },
      (_, i) => data.readInt32LE(i * 4) / 2147483648
    );
    const norm = Math.hypot(...vector);
    await repo.replaceSourceEmbeddings({
      source,
      model: "qwen3-0.6b",
      dimensions: 1024,
      version: "qwen3-0.6b",
      modelArtifactHash: "a".repeat(64),
      tokenizer: "qwen3-embedding-0.6b-gguf",
      inputTransform: "qwen3-retrieval-document-v1",
      pooling: "last",
      normalization: "l2",
      chunks: [
        {
          vector: vector.map((x) => x / norm),
          chunkIndex: 0,
          chunkCount: 1,
          inputTokenCount: 4,
          sourceText: source.text
        }
      ]
    });
  }
}
