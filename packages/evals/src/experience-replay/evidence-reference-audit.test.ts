import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { capturePrivateEvidenceReferenceAudit } from "./evidence-reference-audit.js";

const identity = {
  taskDigest: `sha256:${"a".repeat(64)}`,
  condition: "relevant" as const,
  repeat: 0
};
const questionId = "00000000-0000-4000-8000-000000000001";
const fixtureAudit = () => ({
  version: 1,
  limits: {
    maxAttempts: 25,
    maxEventsPerAttempt: 128,
    maxRecordsPerEvent: 512,
    maxStringLength: 4096,
    maxRecordBytes: 524288
  },
  attempts: [
    {
      attemptOrdinal: 1,
      outcome: "failed",
      omittedEvents: 0,
      events: [
        {
          kind: "submitted_pre_parse",
          operationOrdinal: 2,
          records: [
            {
              location: "$.evidence[0]",
              fields: [
                { name: "sourceId", type: "string", value: "fixture-source" }
              ]
            }
          ],
          omittedRecords: 0,
          omittedBranches: 0
        }
      ]
    }
  ],
  omittedAttempts: 0,
  recordBytes: 100
});
const roots: string[] = [];
const root = async () => {
  const value = await mkdtemp(path.join(os.tmpdir(), "koed-private-audit-"));
  roots.push(value);
  return value;
};
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((value) => rm(value, { recursive: true, force: true }))
  );
});
const artifacts = async (runRoot: string) => {
  const directory = path.join(runRoot, "private/evidence-reference-audit");
  return { directory, names: await readdir(directory) };
};

describe("private evidence reference audit artifacts", () => {
  it("omits identity data containing a known runtime credential before any private write", async () => {
    const runRoot = await root();
    await capturePrivateEvidenceReferenceAudit(
      {
        runRoot,
        executionGeneration: 1,
        executionPrivacy: () => ({
          environment: { MEMORY_API_TOKEN: "fixture-source" },
          additionalSecrets: [],
          privatePaths: []
        })
      },
      identity,
      questionId,
      fixtureAudit()
    );
    const { directory, names } = await artifacts(runRoot);
    const contents = await readFile(path.join(directory, names[0]!), "utf8");
    expect(JSON.parse(contents)).toMatchObject({ status: "unknown_invalid" });
    expect(JSON.parse(contents)).not.toHaveProperty("audit");
    expect(contents).not.toContain("fixture-source");
  });

  it.each([false, true])(
    "keeps rejected candidate prose private and separately gated (%s)",
    async (enabled) => {
      const runRoot = await root();
      const candidate = {
        memoryStatus: "found",
        answerMarkdown: "Private rejected candidate output.",
        evidence: [{ evidence_index: 4 }]
      };
      const candidateAudit = {
        version: 1,
        omittedAttempts: 0,
        attempts: [
          {
            provider: "codex",
            status: "captured",
            attemptOrdinal: 1,
            threadId: "thread-1",
            turnId: "turn-1",
            candidate
          }
        ]
      };
      const target = {
        runRoot,
        executionGeneration: 1,
        ...(enabled
          ? {
              rejectedCandidatePrivacy: () => ({
                environment: {},
                additionalSecrets: [],
                privatePaths: []
              })
            }
          : {})
      };
      await capturePrivateEvidenceReferenceAudit(
        target,
        identity,
        questionId,
        fixtureAudit(),
        candidateAudit
      );
      const { directory, names } = await artifacts(runRoot);
      const contents = await readFile(path.join(directory, names[0]!), "utf8");
      const artifact = JSON.parse(contents) as { rejectedCandidates?: unknown };
      expect(contents.includes(candidate.answerMarkdown)).toBe(enabled);
      if (enabled) {
        expect(artifact.rejectedCandidates).toMatchObject({
          status: "complete",
          attempts: [
            {
              status: "captured",
              judgeEligibility: "eligible",
              candidate: {
                answerMarkdown: candidate.answerMarkdown,
                memoryStatus: "found",
                evidence: [{ evidence_index: 4 }]
              }
            }
          ]
        });
        await capturePrivateEvidenceReferenceAudit(
          target,
          identity,
          questionId,
          fixtureAudit(),
          candidateAudit
        );
        expect(await readFile(path.join(directory, names[0]!), "utf8")).toBe(
          contents
        );
        await capturePrivateEvidenceReferenceAudit(
          { ...target, executionGeneration: 2 },
          identity,
          questionId,
          { ...fixtureAudit(), omittedAttempts: 1 },
          candidateAudit
        );
        const updated = await artifacts(runRoot);
        const other = updated.names.find((name) => name !== names[0])!;
        expect(
          JSON.parse(await readFile(path.join(directory, other), "utf8"))
        ).toMatchObject({
          rejectedCandidates: {
            status: "unknown",
            attempts: [{ judgeEligibility: "unknown" }]
          }
        });
      } else expect(artifact).not.toHaveProperty("rejectedCandidates");
    }
  );

  it("persists bounded identity data with exact private binding and owner-only modes, create-only", async () => {
    const runRoot = await root();
    const target = { runRoot, executionGeneration: 2 };
    await capturePrivateEvidenceReferenceAudit(
      target,
      identity,
      questionId,
      fixtureAudit()
    );
    const { directory, names } = await artifacts(runRoot);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[a-f0-9]{64}\.json$/);
    const file = path.join(directory, names[0]!);
    const contents = await readFile(file, "utf8");
    expect(JSON.parse(contents)).toMatchObject({
      status: "captured",
      binding: { ...identity, executionGeneration: 2, questionId },
      audit: fixtureAudit()
    });
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path.dirname(directory))).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await capturePrivateEvidenceReferenceAudit(
      target,
      identity,
      questionId,
      undefined
    );
    expect(await readFile(file, "utf8")).toBe(contents);
    await capturePrivateEvidenceReferenceAudit(
      { ...target, executionGeneration: 3 },
      identity,
      questionId,
      fixtureAudit()
    );
    expect((await artifacts(runRoot)).names).toHaveLength(2);
  });

  it.each([
    undefined,
    { ...fixtureAudit(), answer: "private prose must not survive" },
    { ...fixtureAudit(), recordBytes: 524289 },
    { ...fixtureAudit(), attempts: Array(26).fill(fixtureAudit().attempts[0]) },
    { ...fixtureAudit(), extra: "x".repeat(2 * 1024 * 1024) }
  ])(
    "records missing/malformed or oversized payloads as unknown without copying their content",
    async (value) => {
      const runRoot = await root();
      await capturePrivateEvidenceReferenceAudit(
        { runRoot, executionGeneration: 1 },
        identity,
        questionId,
        value
      );
      const { directory, names } = await artifacts(runRoot);
      const contents = await readFile(path.join(directory, names[0]!), "utf8");
      expect(JSON.parse(contents)).toMatchObject({
        status: value === undefined ? "unknown_missing" : "unknown_invalid"
      });
      expect(JSON.parse(contents)).not.toHaveProperty("audit");
      expect(contents).not.toContain("private prose");
    }
  );

  it("marks truncated audit coverage unknown", async () => {
    const runRoot = await root();
    await capturePrivateEvidenceReferenceAudit(
      { runRoot, executionGeneration: 1 },
      identity,
      questionId,
      { ...fixtureAudit(), omittedAttempts: 1 }
    );
    const { directory, names } = await artifacts(runRoot);
    expect(
      JSON.parse(await readFile(path.join(directory, names[0]!), "utf8"))
    ).toMatchObject({ status: "unknown_incomplete" });
  });

  it("does not follow a preexisting leaf symlink or a symlinked run root", async () => {
    const runRoot = await root(),
      destination = await root(),
      aliases = await root();
    const target = { runRoot, executionGeneration: 1 };
    await capturePrivateEvidenceReferenceAudit(
      target,
      identity,
      questionId,
      fixtureAudit()
    );
    const { directory, names } = await artifacts(runRoot);
    const file = path.join(directory, names[0]!);
    await rm(file);
    await symlink(path.join(destination, "not-created.json"), file);
    await capturePrivateEvidenceReferenceAudit(
      target,
      identity,
      questionId,
      fixtureAudit()
    );
    expect(await readdir(destination)).toEqual([]);
    const alias = path.join(aliases, "linked-run");
    await symlink(destination, alias);
    await capturePrivateEvidenceReferenceAudit(
      { runRoot: alias, executionGeneration: 1 },
      identity,
      questionId,
      fixtureAudit()
    );
    expect(await readdir(destination)).toEqual([]);
  });

  it.each(["private", "evidence-reference-audit"])(
    "refuses symlinked %s directories without writing to the destination",
    async (component) => {
      const runRoot = await root(),
        destination = await root();
      if (component === "evidence-reference-audit")
        await mkdir(path.join(runRoot, "private"), { mode: 0o700 });
      await symlink(
        destination,
        component === "private"
          ? path.join(runRoot, component)
          : path.join(runRoot, "private", component)
      );
      await capturePrivateEvidenceReferenceAudit(
        { runRoot, executionGeneration: 1 },
        identity,
        questionId,
        fixtureAudit()
      );
      expect(await readdir(destination)).toEqual([]);
    }
  );

  it("refuses unsafe existing directory permissions and repository-overlapping scopes", async () => {
    const runRoot = await root();
    await mkdir(path.join(runRoot, "private"), { mode: 0o755 });
    await capturePrivateEvidenceReferenceAudit(
      { runRoot, executionGeneration: 1 },
      identity,
      questionId,
      fixtureAudit()
    );
    expect(await readdir(path.join(runRoot, "private"))).toEqual([]);
    await expect(
      capturePrivateEvidenceReferenceAudit(
        { runRoot: process.cwd(), executionGeneration: 1 },
        identity,
        questionId,
        fixtureAudit()
      )
    ).resolves.toBeUndefined();
    await expect(
      capturePrivateEvidenceReferenceAudit(
        { runRoot: path.join(runRoot, ".."), executionGeneration: 1 },
        identity,
        questionId,
        fixtureAudit()
      )
    ).resolves.toBeUndefined();
  });
});
