import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { discoverClaudeHistoricalCandidates } from "../src/claude-historical-import.js";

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
      `{"type":"assistant","timestamp":"${daysAgo(0).toISOString()}"`
    );
    const expired = await writeTranscript(
      [{ type: "user", timestamp: old }],
      recent
    );
    await writeTranscript([{ type: "user" }], recent);
    const env = {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_CLAUDE_SESSION_STORE_DIR: claudeHome
    };

    const candidates = await discoverClaudeHistoricalCandidates(env);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      sourceSessionId: eligible,
      latestActivityAt: recent.toISOString(),
      frontierLine: 4
    });
    const frozen = await discoverClaudeHistoricalCandidates(env, [expired]);
    expect(frozen.map((candidate) => candidate.sourceSessionId)).toEqual([
      expired
    ]);
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
});
