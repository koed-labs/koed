import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildNativeReportView,
  renderNativeReportView,
  writeNativeReportView
} from "./native-report.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

function fixture() {
  return {
    schemaVersion: "koed-beam-pilot-report-v1",
    runId: "run",
    setupHash: "setup",
    status: "completed",
    rows: [
      {
        id: "q005-koed",
        questionId: "q005",
        arm: "koed",
        status: "completed",
        category: "event_ordering",
        score: {
          metric: "tau_norm",
          score: 0.34,
          llm_judge_score: 0.5,
          eventOrdering: { final_score: 0.136 }
        },
        memory: {
          diagnostics: {
            localMemoryWorker: {
              candidateCount: 0,
              searchCount: 1,
              memoryStatus: "insufficient",
              failureKind: "resource_limit"
            },
            evidenceBundle: {
              evidence: [],
              retrieval: { searches: [{ hitCount: 20 }] }
            }
          }
        }
      },
      {
        id: "q001-koed",
        arm: "koed",
        status: "completed",
        score: { metric: "llm_judge_score", score: 0.5 }
      }
    ]
  };
}

describe("native benchmark reporting view", () => {
  it.each(["row", "report"])(
    "preserves %s-level truncation in diagnostic coverage",
    (level) => {
      const original = fixture();
      const input =
        level === "report"
          ? { ...original, truncated: true }
          : {
              ...original,
              rows: original.rows.map((row) => ({ ...row, truncated: true }))
            };
      const view = buildNativeReportView(input);
      expect(view.rows[0]?.memory?.searches.completeness).toBe("incomplete");
      expect(view.rows[0]?.memory?.selectedFinalEvidenceCount).toBeNull();
    }
  );
  it("preserves native score identity, splits metrics and distinguishes returned/retained/selected material", () => {
    const original = fixture();
    const before = structuredClone(original);
    const view = buildNativeReportView(original);
    expect(original).toEqual(before);
    expect(view.rows[0]).toMatchObject({
      metric: "tau_norm",
      score: 0.34,
      diagnostics: { llm_judge_score: 0.5, event_ordering_final_score: 0.136 },
      memory: {
        searches: {
          observedReturnedHitOccurrences: 20,
          completeness: "complete"
        },
        retainedCandidateCount: 0,
        selectedFinalEvidenceCount: 0,
        failureKind: "resource_limit"
      }
    });
    expect(view.summaryByMetric).toEqual([
      { arm: "koed", metric: "tau_norm", recorded: 1, scored: 1, mean: 0.34 },
      {
        arm: "koed",
        metric: "llm_judge_score",
        recorded: 1,
        scored: 1,
        mean: 0.5
      }
    ]);
    expect(view.rows[1]?.memory?.retainedCandidateCount).toBeNull();
  });

  it("keeps missing metrics unknown and incomplete rows out of quality means", () => {
    const input = fixture();
    input.rows[0]!.status = "failed";
    const view = buildNativeReportView(input);
    expect(view.rows[0]?.score).toBeNull();
    expect(view.summaryByMetric[0]).toMatchObject({
      recorded: 1,
      scored: 0,
      mean: null
    });
    const unknown = buildNativeReportView({
      ...input,
      rows: [
        {
          id: "q003-koed",
          arm: "koed",
          status: "completed",
          score: { score: 0.25 }
        }
      ]
    });
    expect(unknown.rows[0]).toMatchObject({ metric: null, score: 0.25 });
    expect(unknown.summaryByMetric).toEqual([]);
  });

  it("exports paired LongMemEval scores and diagnostics by distinct recall arm", () => {
    const metric = "longmemeval-upstream-rubric-luna-adaptation";
    const view = buildNativeReportView({
      schemaVersion: "koed-reference-memory-report-v1",
      runId: "paired",
      setupHash: "setup",
      status: "completed",
      setup: { suite: "longmemeval" },
      rows: ["koed", "koed-curated-only"].map((arm, value) => ({
        id: "q1-" + arm,
        questionId: "q1",
        arm,
        status: "completed",
        grade: { metric, value },
        memory: fixture().rows[0]!.memory
      }))
    });
    expect(view.summaryByMetric).toMatchObject([
      { arm: "koed", metric, mean: 0 },
      { arm: "koed-curated-only", metric, mean: 1 }
    ]);
    expect(view.rows[1]!.memory).toEqual(view.rows[0]!.memory);
    expect(renderNativeReportView(view)).toContain("| koed-curated-only |");
  });

  it("reads reference-memory grades without substituting BEAM metrics", () => {
    const view = buildNativeReportView({
      schemaVersion: "koed-reference-memory-report-v1",
      runId: "reference",
      setupHash: "setup",
      status: "completed",
      setup: { suite: "memoryagentbench" },
      rows: [
        {
          id: "question-koed",
          arm: "koed",
          status: "completed",
          grade: { metric: "substring_exact_match", value: 0 }
        }
      ]
    });
    expect(view.rows[0]).toMatchObject({
      metric: "substring_exact_match",
      score: 0,
      kind: "reference"
    });
  });

  it("rejects duplicate identities and unsupported producers", () => {
    const input = fixture();
    input.rows.push(input.rows[0]!);
    expect(() => buildNativeReportView(input)).toThrow("Duplicate");
    expect(() =>
      buildNativeReportView({ ...fixture(), schemaVersion: "unknown" })
    ).toThrow();
    expect(() =>
      buildNativeReportView({
        ...fixture(),
        schemaVersion: "koed-reference-memory-report-v1",
        setup: { suite: "unknown" }
      })
    ).toThrow("Unsupported");
  });

  it("escapes operator-provided report labels in Markdown", () => {
    const view = buildNativeReportView({
      ...fixture(),
      runId: "<script>|\nrun"
    });
    expect(renderNativeReportView(view)).toContain("&lt;script&gt;\\| run");
  });

  it("writes a hash-bound new report without altering or overwriting saved evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "koed-native-report-"));
    directories.push(directory);
    const file = path.join(directory, "native-report.json");
    const bytes = Buffer.from(JSON.stringify(fixture()));
    await writeFile(file, bytes);
    const output = path.join(directory, "new", "view");
    const report = await writeNativeReportView(file, output);
    expect(report.sourceReport).toEqual({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length
    });
    expect(
      JSON.parse(await readFile(path.join(output, "report.json"), "utf8"))
    ).toMatchObject({
      schemaVersion: "koed-native-benchmark-report-view-v1",
      sourceReport: report.sourceReport
    });
    expect(await readFile(file)).toEqual(bytes);
    await expect(writeNativeReportView(file, output)).rejects.toThrow();
    expect(await readFile(file)).toEqual(bytes);
  });

  it("rejects symlink output ancestors before creating directories in their target", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "koed-native-report-link-")
    );
    directories.push(directory);
    const target = path.join(directory, "target");
    await mkdir(target);
    await symlink(target, path.join(directory, "link"));
    const input = path.join(directory, "native-report.json");
    await writeFile(input, JSON.stringify(fixture()));
    await expect(
      writeNativeReportView(input, path.join(directory, "link", "new", "view"))
    ).rejects.toThrow("symlink");
    await expect(lstat(path.join(target, "new"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });
});
