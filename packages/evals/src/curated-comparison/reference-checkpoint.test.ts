import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  loadCuratedSessionCheckpoint,
  saveCuratedSessionCheckpoint
} from "./reference-checkpoint.js";
import { replayCuratedReferenceIntake } from "./reference-intake.js";

describe("Curated Memory reference recovery", () => {
  it("loads only the bound checkpoint and retains just the newest committed dump", async () => {
    const directory = await mkdtemp(join(tmpdir(), "koed-curated-checkpoint-"));
    try {
      const base = {
        directory,
        setupHash: "frozen-setup",
        historyId: "kept-history",
        databaseUrl: "test",
        state: {
          version: 1 as const,
          userId: "00000000-0000-4000-8000-000000000001",
          apiToken: "synthetic",
          pepper: "synthetic",
          projectId: "sample",
          historySha256: "a".repeat(64),
          preparation: {}
        },
        dump: (_url: string, file: string) =>
          writeFile(file, "database snapshot", { flag: "wx" })
      };
      const checkpoint = {
        completedSessions: 1,
        proposed: 1,
        accepted: 1,
        unusableEvidence: 0,
        reviews: [{}]
      };
      const first = await saveCuratedSessionCheckpoint({ ...base, checkpoint });
      const second = await saveCuratedSessionCheckpoint({
        ...base,
        checkpoint: { ...checkpoint, completedSessions: 2, reviews: [{}, {}] },
        previousFile: first
      });
      await expect(access(join(directory, first))).rejects.toMatchObject({
        code: "ENOENT"
      });
      expect(
        (
          await loadCuratedSessionCheckpoint(
            directory,
            base.setupHash,
            base.historyId
          )
        )?.file
      ).toBe(second);
      await expect(
        loadCuratedSessionCheckpoint(directory, "changed", base.historyId)
      ).rejects.toThrow("missing or changed");
      await writeFile(join(directory, second), "corrupted");
      await expect(
        loadCuratedSessionCheckpoint(directory, base.setupHash, base.historyId)
      ).rejects.toThrow("missing or changed");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not run the proposer or reviewer again for completed sessions", async () => {
    const propose = vi.fn(async () => ({ text: '{"proposals":[]}' }));
    const request = vi.fn();
    const checkpoint = {
      completedSessions: 1,
      proposed: 1,
      accepted: 1,
      unusableEvidence: 0,
      reviews: [{ kept: true }]
    };
    const result = await replayCuratedReferenceIntake({
      sessions: [
        { id: "done", turns: [] },
        { id: "next", turns: [] }
      ],
      checkpoint,
      request,
      propose,
      review: vi.fn(),
      model: "gpt-6-luna",
      reviewReasoning: "low",
      executablePath: "unused",
      timeoutMs: 1000
    });
    expect(propose).toHaveBeenCalledExactlyOnceWith(expect.any(String), 1);
    expect(request).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      proposed: 1,
      accepted: 1,
      sourceSessions: 2
    });
  });
});
