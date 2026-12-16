import {
  mkdtemp,
  copyFile,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  campaignTemplateMaterializationSourceHash,
  persistRecordedPreparationLcmAttempt,
  withRecordedPreparationLcmUsage
} from "./recorded-runtime.js";
import type {
  LocalProductAdapterOptions,
  ScheduledLcmJobAttestation
} from "./local-product-adapter.js";
import type { RecordedLcmNativePromptAttempt } from "./recorded-runtime-lcm.js";

describe("native preparation LCM attempt artifacts", () => {
  it("keeps unknown usage private and preserves immutable attempt identity across copies", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "koed-native-lcm-usage-")
    );
    const attempt: RecordedLcmNativePromptAttempt = {
      attemptId: "10000000-0000-4000-8000-000000000001",
      nodeId: "node-1",
      status: "failed",
      model: "test-model",
      promptVersion: "test-version",
      measuredUsage: null
    };
    try {
      await persistRecordedPreparationLcmAttempt(directory, {
        ...attempt,
        prompt: "PRIVATE_PROMPT"
      } as RecordedLcmNativePromptAttempt);
      const original = path.join(
        directory,
        "preparation-lcm-usage",
        `${attempt.attemptId}.json`
      );
      const copied = path.join(directory, "cached-copy.json");
      await copyFile(original, copied);
      const records = await Promise.all(
        [original, copied].map(
          async (file) =>
            JSON.parse(
              await readFile(file, "utf8")
            ) as RecordedLcmNativePromptAttempt
        )
      );
      expect(new Set(records.map((record) => record.attemptId)).size).toBe(1);
      for (const record of records)
        expect(record).toEqual({
          schemaVersion: 1,
          kind: "native-lcm-prompt-attempt",
          ...attempt
        });
      expect((await stat(original)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(original))).mode & 0o777).toBe(0o700);
      await expect(
        persistRecordedPreparationLcmAttempt(directory, {
          ...attempt,
          status: "returned"
        })
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(JSON.parse(await readFile(original, "utf8")) as unknown).toEqual(
        records[0]
      );
      await expect(
        persistRecordedPreparationLcmAttempt(directory, {
          ...attempt,
          attemptId: "../escape"
        })
      ).rejects.toThrow("Invalid LCM native attempt identifier");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("completed preparation LCM usage", () => {
  const attestation: ScheduledLcmJobAttestation = {
    nodeIds: ["node-one"],
    model: "test-model",
    promptVersion: "test-version",
    inputTokens: 101,
    outputTokens: 17,
    nativePromptUsage: [
      {
        scope: "cumulative-total",
        inputTokens: 101,
        cachedInputTokens: null,
        cacheWriteInputTokens: 0,
        outputTokens: 17,
        reasoningOutputTokens: null
      }
    ],
    nativePromptAttemptCount: 1,
    nativePromptUsageComplete: true
  };
  const input = {} as Parameters<
    NonNullable<LocalProductAdapterOptions["runScheduledLcmJobs"]>
  >[0];

  it("retains private unique dispatch records despite a later caller failure", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "koed-preparation-usage-")
    );
    const runner = vi.fn(async () => ({
      ...attestation,
      prompt: "PRIVATE_PROMPT",
      credentials: "PRIVATE_CREDENTIAL"
    }));
    const run = withRecordedPreparationLcmUsage(directory, runner);
    try {
      await expect(
        (async () => {
          const result = await run(input);
          expect(result).toMatchObject(attestation);
          throw new Error("later readiness failed");
        })()
      ).rejects.toThrow("later readiness failed");
      await run(input);
      const root = path.join(directory, "preparation-lcm-usage");
      const files = await readdir(root);
      expect(files).toHaveLength(2);
      expect(new Set(files).size).toBe(2);
      expect((await stat(root)).mode & 0o777).toBe(0o700);
      for (const file of files) {
        expect(file).toMatch(/^[a-f0-9-]{36}\.json$/);
        expect((await stat(path.join(root, file))).mode & 0o777).toBe(0o600);
        expect(
          JSON.parse(await readFile(path.join(root, file), "utf8"))
        ).toEqual({
          schemaVersion: 1,
          kind: "completed-lcm-dispatch",
          attestation
        });
      }
      expect(runner).toHaveBeenCalledTimes(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails before returning when usage cannot be persisted without rerunning LCM", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "koed-preparation-usage-failure-")
    );
    const runner = vi.fn(async () => attestation);
    try {
      await writeFile(path.join(directory, "preparation-lcm-usage"), "blocked");
      const run = withRecordedPreparationLcmUsage(directory, runner);
      await expect(run(input)).rejects.toThrow();
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("recorded Memory materialization identity", () => {
  it("attests the current committed materialization sources deterministically", () => {
    const first = campaignTemplateMaterializationSourceHash();
    expect(first).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(campaignTemplateMaterializationSourceHash()).toBe(first);
  });
});
