import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createReferenceNativeRecorder,
  referenceCompactionTelemetry,
  referenceError,
  referenceUsage
} from "./native-task.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "reference-native-"));
  directories.push(directory);
  const record = createReferenceNativeRecorder({
    directory,
    setupHash: "setup",
    checkInterrupted: () => {}
  });
  const input = {
    role: "reader" as const,
    prompt: "private history",
    profile: { model: "gpt-6-luna" as const, reasoning: "high" as const },
    context: "question-arm"
  };
  return { directory, record, input };
}
describe("reference native admission", () => {
  it("counts explicit compaction method and item signals without inspecting content", () => {
    expect(
      referenceCompactionTelemetry(
        [
          { method: "thread/compacted" },
          {
            method: "item/completed",
            params: { item: { type: "contextCompaction" } }
          },
          {
            method: "item/completed",
            params: {
              item: {
                type: "agentMessage",
                text: "thread/compacted contextCompaction"
              }
            }
          }
        ],
        { modelContextWindow: 128000 }
      )
    ).toMatchObject({
      rawEventsCoverage: "available",
      observedCompactionEventCount: 2,
      modelContextWindow: 128000
    });
  });
  it("does not claim zero compactions when native event coverage is unavailable", () => {
    expect(referenceCompactionTelemetry(undefined, undefined)).toMatchObject({
      rawEventsCoverage: "unavailable",
      observedCompactionEventCount: null,
      modelContextWindow: null
    });
    expect(
      referenceCompactionTelemetry([], { modelContextWindow: -1 })
    ).toMatchObject({
      rawEventsCoverage: "available",
      observedCompactionEventCount: 0,
      modelContextWindow: null
    });
  });
  it("reuses completed calls only for the same prompt, profile and context", async () => {
    const { record, input } = await fixture();
    const run = vi.fn(async () => ({
      text: "answer",
      model: "actual-model",
      tokenUsage: { total: { inputTokens: 20 } }
    }));
    await expect(record({ ...input, run })).resolves.toHaveProperty(
      "model",
      "actual-model"
    );
    await record({ ...input, run });
    expect(run).toHaveBeenCalledTimes(1);
    await record({ ...input, context: "other-arm", run });
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("persists bounded failed-attempt diagnostics and refuses automatic retries", async () => {
    const { directory, record, input } = await fixture();
    const run = vi.fn(async () => {
      throw new Error("failed Bearer secret-token private history", {
        cause: new Error("network unavailable")
      });
    });
    await expect(record({ ...input, run })).rejects.toThrow("failed");
    await expect(record({ ...input, run })).rejects.toThrow(
      "explicit reconciliation"
    );
    expect(run).toHaveBeenCalledTimes(1);
    const file = (await readdir(path.join(directory, "calls")))[0]!;
    const result = JSON.parse(
      await readFile(path.join(directory, "calls", file), "utf8")
    ) as {
      status: string;
      diagnostics: { message: string; cause: string };
      usage: { inputTokens: number | null };
      cost: unknown;
    };
    expect(result.status).toBe("failed");
    expect(result.diagnostics.message).toContain("[credential]");
    expect(result.diagnostics.message).not.toContain("private history");
    expect(result.diagnostics.cause).toBe("network unavailable");
    expect(result.usage.inputTokens).toBeNull();
    expect(result.cost).toBeNull();
  });
  it("writes admission before running the process, preserving interrupted calls", async () => {
    const { directory, record, input } = await fixture();
    await record({
      ...input,
      run: async () => {
        const file = (await readdir(path.join(directory, "calls")))[0]!;
        expect(
          (
            JSON.parse(
              await readFile(path.join(directory, "calls", file), "utf8")
            ) as { status: string }
          ).status
        ).toBe("pending");
        return { text: "done" };
      }
    });
  });
  it("keeps unknown and measured-zero usage distinct", () => {
    expect(referenceUsage(undefined).inputTokens).toBeNull();
    expect(
      referenceUsage({ last: { inputTokens: 0, cachedInputTokens: 0 } })
        .inputTokens
    ).toBe(0);
    expect(referenceError(new Error("x".repeat(8000))).message).toHaveLength(
      2048
    );
  });
  it("uses validated per-turn deltas and keeps cache and reasoning as subsets", () => {
    expect(
      referenceUsage({
        total: {
          inputTokens: 25,
          cachedInputTokens: 10,
          outputTokens: 8,
          reasoningOutputTokens: 4
        },
        totalBeforeTurn: {
          inputTokens: 20,
          cachedInputTokens: 8,
          outputTokens: 3,
          reasoningOutputTokens: 1
        }
      })
    ).toMatchObject({
      scope: "turn-delta",
      inputTokens: 5,
      cachedInputTokens: 2,
      outputTokens: 5,
      reasoningOutputTokens: 3
    });
    expect(
      referenceUsage({
        total: {
          inputTokens: 1,
          cachedInputTokens: 2,
          outputTokens: 1,
          reasoningOutputTokens: 2
        }
      })
    ).toMatchObject({ cachedInputTokens: null, reasoningOutputTokens: null });
    expect(
      referenceUsage({
        total: { inputTokens: 1 },
        totalBeforeTurn: { inputTokens: 2 }
      }).inputTokens
    ).toBeNull();
  });
});
