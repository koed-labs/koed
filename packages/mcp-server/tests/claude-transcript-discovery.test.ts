import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { listSubagents } from "@anthropic-ai/claude-agent-sdk";
import {
  createClaudeHistoricalProviderAdapter,
  discoverClaudeHistoricalCandidates
} from "../src/claude-historical-import.js";
import { transcriptIndex } from "../src/claude-transcript-discovery.js";
import { scheduleHistoricalPages } from "../src/historical-ingestion-windows.js";
import { MemoryApiError, type MemoryApiClient } from "../src/index.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  listSubagents: vi.fn()
}));

it.each([false, true])(
  "rediscovers older Claude history at the saved anchor after live activity (registered: %s)",
  async (registered) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "koed-claude-widen-"));
    try {
      const project = path.join(home, "projects", "-work-project");
      await mkdir(project, { recursive: true });
      const sessionId = randomUUID();
      const file = path.join(project, sessionId + ".jsonl");
      const anchor = "2026-08-17T00:00:00.000Z";
      const before = "2026-08-10T00:00:00.000Z";
      const record = (timestamp: string) =>
        JSON.stringify({
          type: "user",
          sessionId,
          cwd: "/work/project",
          timestamp
        }) + "\n";
      const prefix = record(before);
      await writeFile(file, prefix);
      vi.mocked(listSubagents).mockResolvedValue([]);
      const client = {
        lookupConversationSourceArtifact: async () => {
          if (!registered)
            throw new MemoryApiError("not found", { status: 404 });
          return {
            artifact: { id: "live", liveStartOffset: Buffer.byteLength(prefix) }
          };
        }
      } as unknown as MemoryApiClient;
      const adapter = createClaudeHistoricalProviderAdapter({
        client,
        env: { CLAUDE_CONFIG_DIR: home, KOED_CLAUDE_SESSION_STORE_DIR: home }
      });
      const initial = adapter.selectCandidates(
        await adapter.discoverCandidates!(),
        new Date(anchor)
      );
      expect(scheduleHistoricalPages(initial, anchor, 2, 7).selections).toEqual(
        []
      );
      await appendFile(file, record("2026-08-18T00:00:00.000Z"));
      const candidates = await adapter.discoverCandidates!(
        undefined,
        undefined,
        anchor
      );
      const widened = adapter.selectCandidates(candidates, new Date(anchor));
      expect(
        scheduleHistoricalPages(widened, anchor, "all", 7).selections
      ).toEqual([
        expect.objectContaining({
          candidateId: sessionId,
          latestActivityAt: before,
          frontierOffset: Buffer.byteLength(prefix)
        })
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
);

it.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"]
])(
  "counts the source bytes before activation with %s line endings",
  async (_name, newline) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "koed-claude-offset-"));
    try {
      const transcript = path.join(root, "offset.jsonl");
      const historicalMessage = {
        uuid: "before-activation",
        timestamp: "2026-08-11T12:00:00.000Z",
        text: "Résumé"
      };
      // Put the CR and the LF in different chunks of the default file stream.
      const padding =
        64 * 1024 - 1 - Buffer.byteLength(JSON.stringify(historicalMessage));
      const historicalRecord =
        JSON.stringify({
          ...historicalMessage,
          text: historicalMessage.text + "x".repeat(padding)
        }) + newline;
      const liveMessage = {
        uuid: "after-activation",
        timestamp: "2026-08-11T12:01:00.000Z"
      };
      const liveRecord = JSON.stringify(liveMessage) + newline;
      await writeFile(transcript, historicalRecord + liveRecord);

      const index = await transcriptIndex(
        transcript,
        "2026-08-11T12:00:30.000Z"
      );
      expect(index).toMatchObject({
        activationOffset: Buffer.byteLength(historicalRecord),
        activationLine: 1,
        activationTimestamp: liveMessage.timestamp,
        lineCount: 2
      });
      const bytes = await readFile(transcript);
      expect(bytes.subarray(index.activationOffset).toString("utf8")).toBe(
        liveRecord
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it("discovers historical Claude identity after a relocated transcript prefix", async () => {
  const claudeHome = await mkdtemp(
    path.join(os.tmpdir(), "koed-claude-history-")
  );
  try {
    const project = path.join(claudeHome, "projects", "-work-project");
    await mkdir(project, { recursive: true });
    const sourceSessionId = randomUUID();
    const cwd = "/fixtures/current-project";
    const transcript = path.join(project, `${sourceSessionId}.jsonl`);
    const relocatedRecord = {
      type: "assistant",
      sessionId: randomUUID(),
      cwd: "/fixtures/original-project",
      message: { content: "x".repeat(1024 * 1024) }
    };
    const currentRecord = {
      type: "user",
      sessionId: sourceSessionId,
      cwd,
      timestamp: "2026-08-11T12:00:00.000Z"
    };
    await writeFile(
      transcript,
      `${JSON.stringify(relocatedRecord)}\n${JSON.stringify(currentRecord)}\n`
    );

    vi.mocked(listSubagents).mockResolvedValue([]);
    const env = { CLAUDE_CONFIG_DIR: claudeHome };
    for (const candidates of [
      await discoverClaudeHistoricalCandidates(env),
      await discoverClaudeHistoricalCandidates(env, [sourceSessionId])
    ]) {
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({ sourceSessionId, cwd });
    }
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
});

it("selects automatic Claude history by the last complete timed record", async () => {
  const claudeHome = await mkdtemp(
    path.join(os.tmpdir(), "koed-claude-history-")
  );
  try {
    const project = path.join(claudeHome, "projects", "-work-project");
    await mkdir(project, { recursive: true });
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 24 * 60 * 60 * 1_000);
    const recent = daysAgo(2);
    const old = daysAgo(60);
    const writeTranscript = async (
      entries: Record<string, unknown>[],
      modifiedAt: Date,
      incomplete = ""
    ) => {
      const sessionId = randomUUID();
      const transcript = path.join(project, `${sessionId}.jsonl`);
      const lines = entries.map((entry) =>
        JSON.stringify({
          uuid: randomUUID(),
          sessionId,
          cwd: "/work/project",
          ...entry
        })
      );
      await writeFile(transcript, `${lines.join("\n")}\n${incomplete}`);
      await utimes(transcript, modifiedAt, modifiedAt);
      return sessionId;
    };
    const eligible = await writeTranscript(
      [
        { type: "user", timestamp: old },
        { type: "assistant", timestamp: recent },
        {
          type: "api-request-blob",
          timestamp: daysAgo(1),
          data: "é".repeat(70_000)
        },
        { type: "last-prompt" }
      ],
      old,
      JSON.stringify({ type: "assistant", timestamp: daysAgo(0) })
    );
    const expired = await writeTranscript(
      [{ type: "user", timestamp: old }],
      recent,
      JSON.stringify({ type: "assistant", timestamp: daysAgo(0) })
    );
    const subagents = path.join(project, eligible, "subagents");
    vi.mocked(listSubagents).mockImplementation(async (sessionId) =>
      sessionId === eligible ? ["ab123"] : []
    );
    await mkdir(subagents, { recursive: true });
    const auxiliary = '{"type":"assistant","agentId":"ab123"}\n';
    await writeFile(
      path.join(subagents, "agent-ab123.jsonl"),
      `${auxiliary}{"type":"assistant"}`
    );
    await writeTranscript([{ type: "user" }], recent);
    const env = {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_CLAUDE_SESSION_STORE_DIR: claudeHome
    };

    const candidates = await discoverClaudeHistoricalCandidates(env);
    expect(candidates).toHaveLength(2);
    const candidate = candidates.find(
      ({ sourceSessionId }) => sourceSessionId === eligible
    );
    expect(candidate).toMatchObject({
      sourceSessionId: eligible,
      latestActivityAt: recent.toISOString(),
      frontierLine: 4
    });
    const adapter = createClaudeHistoricalProviderAdapter({
      client: {} as MemoryApiClient,
      env
    });
    const anchor = new Date();
    const selected = adapter.selectCandidates(candidates, anchor);
    expect(selected.map(({ candidateId }) => candidateId)).toEqual([
      eligible,
      expired
    ]);
    expect(
      scheduleHistoricalPages(
        selected,
        anchor.toISOString(),
        30,
        7
      ).selections.map(({ candidateId }) => candidateId)
    ).toEqual([eligible]);
    const mainBytes = await readFile(path.join(project, `${eligible}.jsonl`));
    expect(candidate?.frontierOffset).toBe(mainBytes.lastIndexOf(0x0a) + 1);
    expect(candidate?.components).toContainEqual(
      expect.objectContaining({
        componentId: "subagent.ab123",
        frontierOffset: Buffer.byteLength(auxiliary),
        frontierLine: 1
      })
    );
    const frozen = await discoverClaudeHistoricalCandidates(env, [expired]);
    expect(frozen.map((candidate) => candidate.sourceSessionId)).toEqual([
      expired
    ]);
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
});

it("indexes Claude API failures and exit codes without copying error text", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-index-"));
  try {
    const file = path.join(root, "transcript.jsonl");
    const timestamp = "2026-09-01T12:00:00.000Z";
    await writeFile(
      file,
      [
        {
          uuid: "result",
          timestamp,
          toolUseResult: { exitCode: 2, stderr: "private" }
        },
        { uuid: "error", timestamp, isApiErrorMessage: true, error: "private" }
      ]
        .map((entry) => JSON.stringify(entry) + "\n")
        .join("")
    );
    const index = await transcriptIndex(file, timestamp);
    expect(index.envelopes.get("result")).toMatchObject({ exitCode: 2 });
    expect(index.envelopes.get("error")).toMatchObject({ apiError: true });
    expect(JSON.stringify([...index.envelopes])).not.toContain("private");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
