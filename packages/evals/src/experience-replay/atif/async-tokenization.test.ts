import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  sanitizeAtifTrajectory,
  type AtifSanitizationOptions,
  type HarborFreezeManifest
} from "./sanitizer.js";
import { sanitizeAtifTrajectoryAsync } from "./async-tokenization.js";
import type { ExactEmbeddingTokenAccounting } from "../exact-embedding-tokenizer.js";

const identity: ExactEmbeddingTokenAccounting = {
  schemaVersion: "koed-exact-embedding-token-accounting-v1",
  implementation: "llama-tokenize",
  binarySha256: "a".repeat(64),
  modelArtifactSha256: "b".repeat(64),
  addSpecial: false,
  parseSpecial: true
};
const fixture = (messages = ["repeat", "repeat"]) => {
  const raw = JSON.stringify({
    schema_version: "ATIF-v1.7",
    agent: { name: "codex", version: "0.163.0" },
    steps: messages.map((message, i) => ({
      step_id: i + 1,
      source: "agent",
      message
    }))
  });
  const freezeManifest: HarborFreezeManifest = {
    schema_version: "koed-harbor-freeze-v1",
    adapter: {
      name: "harbor-codex",
      version: "0.21.0",
      commit: "64afbbcb62165950301e1a6407c729aa26d844ff",
      raw_reasoning_capture_disabled: true
    },
    source_attempt: {
      trial_id: "trial-1",
      task_name: "terminal-bench/example"
    },
    lifecycle: [
      "agent_started",
      "agent_ended",
      "trajectory_materialized",
      "verification_started"
    ].map((event, i) => ({
      ordinal: i + 1,
      event,
      timestamp: `2026-08-12T00:00:0${i}Z`
    })) as HarborFreezeManifest["lifecycle"],
    cutoff: {
      agent_last_native_event_ordinal: messages.length,
      step_identities: messages.map((_, i) => ({
        step_id: i + 1,
        identity_sha256: `sha256:${createHash("sha256")
          .update(`${i + 1}:${i + 1}`)
          .digest("hex")}`,
        last_native_event_ordinal: i + 1
      }))
    },
    frozen_artifact: {
      relative_path: "trajectory.json",
      sha256: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
      size_bytes: Buffer.byteLength(raw),
      file_identity: { device: 1, inode: 2 }
    }
  };
  const options: AtifSanitizationOptions = {
    taskDigest: "sha256:task",
    sourceAttemptId: "source-1",
    freezeManifest,
    countEmbeddingTokens: () => 7
  };
  return { raw, options };
};

describe("asynchronous exact ATIF accounting", () => {
  it("deduplicates private strings but counts every occurrence in the unchanged pure checker", async () => {
    const { raw, options } = fixture();
    const counter = vi
      .fn<(text: string) => Promise<number>>()
      .mockResolvedValue(7);
    const reports = vi.fn();
    const result = await sanitizeAtifTrajectoryAsync(raw, {
      ...options,
      countEmbeddingTokens: counter,
      tokenAccounting: identity,
      onAccounting: reports
    });
    const expected = sanitizeAtifTrajectory(raw, options);
    expect(result.trajectory).toEqual(expected.trajectory);
    expect(result.normalizedItems).toEqual(expected.normalizedItems);
    expect(result.manifest.limitUsage).toEqual(expected.manifest.limitUsage);
    expect(result.manifest.tokenAccounting).toEqual(identity);
    expect(
      counter.mock.calls.filter(([text]) => text === "repeat")
    ).toHaveLength(1);
    expect(reports).toHaveBeenCalledOnce();
    expect(reports.mock.calls[0]?.[0]).toMatchObject({
      uniqueTexts: 2,
      tokenizerCalls: 2,
      identity
    });
    expect(JSON.stringify(reports.mock.calls)).not.toContain("repeat");
  });

  it("keeps the exact token hard gate in the final pass", async () => {
    const { raw, options } = fixture();
    const reports = vi.fn();
    await expect(
      sanitizeAtifTrajectoryAsync(raw, {
        ...options,
        countEmbeddingTokens: async () => 4_000_001,
        onAccounting: reports
      })
    ).rejects.toThrow("ALLOWED_TOKEN_LIMIT");
    expect(reports).not.toHaveBeenCalled();
  });

  it("validates privacy and cutoff evidence before any native tokenization", async () => {
    const { raw, options } = fixture(["sk-proj-test-fixture"]);
    const counter = vi.fn(async () => 1);
    await expect(
      sanitizeAtifTrajectoryAsync(raw, {
        ...options,
        freezeManifest: undefined,
        countEmbeddingTokens: counter
      })
    ).rejects.toThrow();
    expect(counter).not.toHaveBeenCalled();
  });

  it("tokenizes only redacted credential values, not original secrets", async () => {
    const secret = "Bearer abcdefghijklmnop";
    const { raw, options } = fixture([secret]);
    const counter = vi
      .fn<(text: string) => Promise<number>>()
      .mockResolvedValue(1);
    const result = await sanitizeAtifTrajectoryAsync(raw, {
      ...options,
      countEmbeddingTokens: counter
    });
    expect(JSON.stringify(counter.mock.calls)).not.toContain(secret);
    expect(result.canonicalJson).not.toContain(secret);
    expect(JSON.stringify(counter.mock.calls)).toContain(
      "REDACTED_BEARER_TOKEN"
    );
  });

  it.each([NaN, -1, 1.5, Infinity])(
    "fails closed on invalid exact count %s",
    async (count) => {
      const { raw, options } = fixture();
      await expect(
        sanitizeAtifTrajectoryAsync(raw, {
          ...options,
          countEmbeddingTokens: async () => count
        })
      ).rejects.toThrow("INVALID_EXACT_TOKENIZER_COUNT");
    }
  );

  it("propagates tokenizer failures and cancellation without publishing provisional output", async () => {
    const { raw, options } = fixture();
    const reports = vi.fn();
    await expect(
      sanitizeAtifTrajectoryAsync(raw, {
        ...options,
        countEmbeddingTokens: async () => {
          throw new Error("EXACT_TOKENIZER_TIMEOUT");
        },
        onAccounting: reports
      })
    ).rejects.toThrow("EXACT_TOKENIZER_TIMEOUT");
    const controller = new AbortController();
    await expect(
      sanitizeAtifTrajectoryAsync(raw, {
        ...options,
        signal: controller.signal,
        countEmbeddingTokens: async () => {
          controller.abort();
          return 1;
        },
        onAccounting: reports
      })
    ).rejects.toThrow();
    expect(reports).not.toHaveBeenCalled();
  });

  it("supports deterministic synchronous fixture counters without claiming exact native provenance", async () => {
    const { raw, options } = fixture();
    expect(await sanitizeAtifTrajectoryAsync(raw, options)).toEqual(
      sanitizeAtifTrajectory(raw, options)
    );
  });

  it("snapshots raw bytes, policy and identity before asynchronous work", async () => {
    const { raw, options } = fixture();
    const bytes = Buffer.from(raw);
    const mutableIdentity = { ...identity };
    const expected = sanitizeAtifTrajectory(raw, options);
    const result = await sanitizeAtifTrajectoryAsync(bytes, {
      ...options,
      tokenAccounting: mutableIdentity,
      countEmbeddingTokens: async () => {
        bytes.fill(0);
        options.freezeManifest!.frozen_artifact.sha256 = `sha256:${"0".repeat(64)}`;
        mutableIdentity.binarySha256 = "c".repeat(64);
        await Promise.resolve();
        return 7;
      }
    });
    expect(result.canonicalJson).toBe(expected.canonicalJson);
    expect(result.manifest.inputSha256).toBe(expected.manifest.inputSha256);
    expect(result.manifest.tokenAccounting).toEqual(identity);
  });
});
