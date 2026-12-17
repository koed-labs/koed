import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashFile, hashValue } from "../benchmark/provenance.js";
import { referenceSourceSha256 } from "../beam/product.js";
import { loadPreparedQaRun, longMemEvalSourceSessions } from "./prepared-qa.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "prepared-qa-"));
  directories.push(directory);
  const sourceSessions = longMemEvalSourceSessions({
    schema: "koed-longmemeval-unlabelled-source-v1",
    item_id: "pilot-item-01",
    question: "Where?",
    question_date: "2026",
    haystack_dates: ["2025"],
    haystack_session_ids: ["source-session"],
    haystack_sessions: [[{ role: "user", content: "Synthetic memory" }]]
  });
  const source = {
    repository_commit: "commit",
    source_fingerprint: "source",
    execution_fingerprint: "execution"
  };
  const runtime = { source };
  const services = { embedding: { model_artifact_sha256: "a".repeat(64) } };
  const lcm = { model: "gpt-6-luna", reasoning: "medium" };
  const configuration = { benchmark: "longmemeval", arms: ["koed"], lcm };
  const setup = {
    configuration,
    source,
    runtime,
    services,
    dataset: { selectedQuestionIds: ["pilot-item-01"] }
  };
  const setupHash = hashValue(setup);
  const preparation = {
    transformation: sourceSessions.transformation,
    benchmark: "longmemeval",
    embeddingArtifactHash: services.embedding.model_artifact_sha256,
    projectedEventIds: ["event"],
    sourceSessionMappings: [
      {
        position: 0,
        sourceSessionId: "source-session",
        sessionId: "product-session",
        projectedEventIds: ["event"]
      }
    ]
  };
  const state = {
    version: 1,
    userId: "user",
    apiToken: "token",
    pepper: "pepper",
    projectId: "project",
    historySha256: referenceSourceSha256(sourceSessions),
    preparation
  };
  const historyDirectory = path.join(
    directory,
    "histories",
    hashValue("pilot-item-01")
  );
  await mkdir(historyDirectory, { recursive: true });
  const save = async (file: string, value: unknown) => {
    await writeFile(path.join(directory, file), JSON.stringify(value));
  };
  await save("reference-run.json", {
    schemaVersion: "koed-reference-memory-run-v1",
    runId: "producer",
    setupHash,
    setup,
    status: "completed"
  });
  const report = {
    schemaVersion: "koed-reference-memory-report-v1",
    runId: "producer",
    setupHash,
    setup,
    status: "completed",
    rows: [
      {
        id: "pilot-item-01-koed",
        questionId: "pilot-item-01",
        historyId: "pilot-item-01",
        arm: "koed",
        status: "completed"
      }
    ],
    preparations: { "pilot-item-01": { ...preparation, restored: false } },
    usage: { calls: [] }
  };
  await save("native-report.json", report);
  await save("resolved-config.json", configuration);
  await save("encryption-key.private.json", {
    key: Buffer.alloc(32, 7).toString("base64")
  });
  await writeFile(
    path.join(historyDirectory, "prepared-memory.dump"),
    "synthetic dump"
  );
  await writeFile(
    path.join(historyDirectory, "prepared-state.private.json"),
    JSON.stringify(state)
  );
  await writeFile(
    path.join(historyDirectory, "prepared-database.json"),
    JSON.stringify({
      setupHash,
      historySha256: hashValue(sourceSessions),
      sha256: await hashFile(
        path.join(historyDirectory, "prepared-memory.dump")
      )
    })
  );
  await writeFile(
    path.join(historyDirectory, "preparation-attempt.json"),
    JSON.stringify({
      status: "completed",
      setupHash,
      historyId: "pilot-item-01"
    })
  );
  const options = {
    directory,
    source,
    runtime,
    services,
    lcm,
    histories: [{ id: "pilot-item-01", sourceSessions }]
  };
  return { directory, historyDirectory, options, state, report, save };
}
function lcmCall(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    id: "a".repeat(64),
    role: "lcm",
    status: "completed",
    setupHash: f.report.setupHash,
    profile: f.options.lcm,
    context: "pilot-item-01",
    promptSha256: hashValue("synthetic LCM prompt"),
    startedAt: "2026-11-06T12:00:00.000Z"
  };
}
async function saveCalls(
  f: Awaited<ReturnType<typeof fixture>>,
  calls: ReturnType<typeof lcmCall>[]
) {
  await mkdir(path.join(f.directory, "calls"), { recursive: true });
  for (const call of calls) await f.save(`calls/${call.id}.json`, call);
  await f.save("native-report.json", { ...f.report, usage: { calls } });
}
describe("completed QA preparation reuse", () => {
  it("binds immutable producer evidence and exact source sessions", async () => {
    const f = await fixture();
    const before = await readFile(
      path.join(f.historyDirectory, "prepared-state.private.json")
    );
    const prepared = await loadPreparedQaRun(f.options);
    expect(prepared.histories["pilot-item-01"]!.state).toEqual(f.state);
    expect(prepared.evidence.producerRunId).toBe("producer");
    expect(Object.keys(prepared.evidence.files)).toHaveLength(8);
    expect(
      await readFile(
        path.join(f.historyDirectory, "prepared-state.private.json")
      )
    ).toEqual(before);
    await expect(
      loadPreparedQaRun({
        ...f.options,
        lcm: { model: "gpt-6-luna", reasoning: "high" }
      })
    ).rejects.toThrow("profile mismatch");
  });
  it("rejects mutated dumps, mappings and incomplete producers", async () => {
    const f = await fixture();
    await writeFile(
      path.join(f.historyDirectory, "prepared-memory.dump"),
      "tampered"
    );
    await expect(loadPreparedQaRun(f.options)).rejects.toThrow(
      "binding mismatch"
    );
    await writeFile(
      path.join(f.historyDirectory, "prepared-memory.dump"),
      "synthetic dump"
    );
    await writeFile(
      path.join(f.historyDirectory, "prepared-state.private.json"),
      JSON.stringify({
        ...f.state,
        preparation: {
          ...f.state.preparation,
          sourceSessionMappings: [
            {
              position: 0,
              sourceSessionId: "foreign",
              sessionId: "product-session",
              projectedEventIds: ["event"]
            }
          ]
        }
      })
    );
    await expect(loadPreparedQaRun(f.options)).rejects.toThrow("mapping");
    await f.save("native-report.json", { ...f.report, status: "partial" });
    await expect(loadPreparedQaRun(f.options)).rejects.toThrow("completed run");
  });
  it("requires a completed Koed arm rather than accepting another QA arm", async () => {
    const f = await fixture();
    const configuration = {
      ...f.report.setup.configuration,
      arms: ["no-history"]
    };
    const setup = { ...f.report.setup, configuration };
    const setupHash = hashValue(setup);
    await f.save("resolved-config.json", configuration);
    await f.save("reference-run.json", {
      schemaVersion: "koed-reference-memory-run-v1",
      runId: "producer",
      status: "completed",
      setupHash,
      setup
    });
    await f.save("native-report.json", {
      ...f.report,
      setupHash,
      setup,
      rows: [
        {
          id: "pilot-item-01-no-history",
          questionId: "pilot-item-01",
          historyId: "pilot-item-01",
          arm: "no-history",
          status: "completed"
        }
      ]
    });
    await expect(loadPreparedQaRun(f.options)).rejects.toThrow("Koed cohort");
  });
  it("binds recorded LCM roles and profiles to their durable call records", async () => {
    const f = await fixture();
    const call = lcmCall(f);
    await mkdir(path.join(f.directory, "calls"));
    await f.save(`calls/${call.id}.json`, {
      ...call,
      result: { synthetic: true }
    });
    await f.save("native-report.json", {
      ...f.report,
      usage: { calls: [call] }
    });
    expect(
      (await loadPreparedQaRun(f.options)).evidence.recordedLcmCallIds
    ).toEqual([call.id]);
    await f.save(`calls/${call.id}.json`, {
      ...call,
      profile: { ...f.options.lcm, reasoning: "high" }
    });
    await expect(loadPreparedQaRun(f.options)).rejects.toThrow(
      "call record mismatch"
    );
  });
  it("retains every startup attempt when the same work later succeeds", async () => {
    const f = await fixture();
    const failed = { ...lcmCall(f), status: "failed" };
    const completed = {
      ...lcmCall(f),
      id: `${"a".repeat(64)}-${"b".repeat(16)}`,
      startedAt: "2026-11-06T12:00:11.000Z"
    };
    // Filename/report order need not match attempt chronology.
    await saveCalls(f, [completed, failed]);
    const before = await readFile(
      path.join(f.directory, `calls/${failed.id}.json`)
    );
    const prepared = await loadPreparedQaRun(f.options);
    expect(prepared.evidence.recordedLcmCallIds).toEqual([
      completed.id,
      failed.id
    ]);
    expect(prepared.evidence.completedLcmCallCount).toBe(1);
    expect(prepared.evidence.failedLcmCallCount).toBe(1);
    expect(Object.keys(prepared.evidence.files)).toHaveLength(10);
    expect(prepared.evidence.files[`calls/${failed.id}.json`]).toBe(
      await hashFile(path.join(f.directory, `calls/${failed.id}.json`))
    );
    expect(
      await readFile(path.join(f.directory, `calls/${failed.id}.json`))
    ).toEqual(before);
  });
  it.each(["pending", "unknown"])("rejects %s LCM attempts", async (status) => {
    const f = await fixture();
    await saveCalls(f, [{ ...lcmCall(f), status }]);
    await expect(loadPreparedQaRun(f.options)).rejects.toThrow(
      "role/profile mismatch"
    );
  });
  it.each(["missing", "earlier", "different-prompt"])(
    "rejects an unrecovered failure with a %s completion",
    async (variant) => {
      const f = await fixture();
      const failed = { ...lcmCall(f), status: "failed" };
      const completed = {
        ...lcmCall(f),
        id: "b".repeat(64),
        startedAt:
          variant === "earlier"
            ? "2026-11-06T11:59:00.000Z"
            : "2026-11-06T12:00:11.000Z",
        promptSha256:
          variant === "different-prompt"
            ? hashValue("different work")
            : failed.promptSha256
      };
      await saveCalls(
        f,
        variant === "missing" ? [failed] : [failed, completed]
      );
      await expect(loadPreparedQaRun(f.options)).rejects.toThrow(
        "unrecovered LCM call failure"
      );
    }
  );
  it.each(["profile", "setup", "context", "prompt", "id", "raw"])(
    "rejects mismatched failed-attempt %s evidence despite recovery",
    async (variant) => {
      const f = await fixture();
      const failed = { ...lcmCall(f), status: "failed" };
      const completed = {
        ...lcmCall(f),
        id: "b".repeat(64),
        startedAt: "2026-11-06T12:00:11.000Z"
      };
      if (variant === "profile")
        failed.profile = { ...failed.profile, reasoning: "high" };
      if (variant === "setup") failed.setupHash = "foreign";
      if (variant === "context") failed.context = "foreign";
      if (variant === "prompt") failed.promptSha256 = "invalid";
      if (variant === "id") failed.id = "invalid";
      await saveCalls(f, [failed, completed]);
      if (variant === "raw")
        await f.save(`calls/${failed.id}.json`, {
          ...failed,
          status: "completed"
        });
      await expect(loadPreparedQaRun(f.options)).rejects.toThrow(
        variant === "raw" ? "call record mismatch" : "role/profile mismatch"
      );
    }
  );
  it("requires completed history preparation after a recovered call", async () => {
    const f = await fixture();
    await saveCalls(f, [
      { ...lcmCall(f), status: "failed" },
      {
        ...lcmCall(f),
        id: "b".repeat(64),
        startedAt: "2026-11-06T12:00:11.000Z"
      }
    ]);
    await f.save(
      `histories/${hashValue("pilot-item-01")}/preparation-attempt.json`,
      {
        status: "pending",
        setupHash: f.report.setupHash,
        historyId: "pilot-item-01"
      }
    );
    await expect(loadPreparedQaRun(f.options)).rejects.toThrow(
      "binding mismatch"
    );
  });
});
