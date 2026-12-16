import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadIndexedBenchmarkResults,
  type IndexedBenchmarkRegistration
} from "./catalog-index.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-index-"));
  directories.push(root);
  const rootsPath = path.join(root, "roots.json"),
    indexPath = path.join(root, "index.json");
  await writeFile(
    rootsPath,
    JSON.stringify({
      schema_version: "koed-benchmark-private-roots-v1",
      roots: { evidence: root }
    })
  );
  async function artifact(name: string, value: unknown) {
    const bytes = Buffer.from(JSON.stringify(value));
    await writeFile(path.join(root, name), bytes);
    return {
      root: "evidence",
      path: name,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length
    };
  }
  async function entry(
    id: string,
    overrides: Partial<IndexedBenchmarkRegistration> = {}
  ): Promise<IndexedBenchmarkRegistration> {
    return {
      id,
      suite: "beam",
      producer: "beam-native-v1",
      track: {
        id: "frozen",
        comparison_sha256: "c".repeat(64),
        model: "model",
        reasoning: "high",
        instruction_condition: "reader",
        protocol: "beam-pilot-v1"
      },
      report: await artifact(`${id}-report.json`, {
        schemaVersion: "koed-beam-pilot-report-v1",
        runId: id,
        setupHash: "a".repeat(64),
        status: "completed",
        rows: [
          { id: "q1-koed", questionId: "q1", arm: "koed", status: "completed" }
        ],
        summary: null
      }),
      setup: await artifact(`${id}-setup.json`, {
        schemaVersion: "koed-beam-pilot-run-v1",
        runId: id,
        setupHash: "a".repeat(64),
        status: "completed",
        setup: {}
      }),
      provenance: [],
      status: "completed",
      attempted_at: "2026-01-01T00:00:00Z",
      completed_at: "2026-01-01T01:00:00Z",
      supersedes: [],
      constituents: [],
      ...overrides
    };
  }
  async function load(entries: IndexedBenchmarkRegistration[]) {
    await writeFile(
      indexPath,
      JSON.stringify({
        schema_version: "koed-benchmark-catalog-index-v1",
        entries
      })
    );
    return loadIndexedBenchmarkResults(indexPath, rootsPath);
  }
  return { root, artifact, entry, load, indexPath, rootsPath };
}
function full20() {
  const attempts = ["model-a", "model-b"].flatMap((model) =>
    ["cold", "memory"]
      .flatMap((condition) =>
        Array.from({ length: 20 }, (_, task) =>
          [1, 2, 3].map((repeat) => ({
            model,
            condition,
            repeat,
            task: `task-${task}`,
            taskSha256: `sha256:${String(task).padStart(64, "0")}`,
            score: 0
          }))
        )
      )
      .flat()
  );
  return {
    schema: "koed-tb4-full20-luna-haiku-final-v1",
    scope: { tasks: 20, models: 2, repeats: 3, outcomes: 240 },
    attempts,
    summary: ["model-a", "model-b"].flatMap((model) =>
      ["cold", "memory"].map((condition) => ({
        model,
        condition,
        attempts: 60,
        passes: 0,
        successRate: 0 as number | null
      }))
    ),
    provenanceComplete: false
  };
}
function beamThreeHistory() {
  const histories = ["Coding1", "Writing6", "Recommendation13"];
  return {
    schemaVersion: "koed-beam-three-history-analysis-v1",
    validation: {
      histories: 3,
      sourceQuestions: 60,
      outcomes: 180,
      allInputHashesUnchanged: true
    },
    rows: histories.flatMap((history) =>
      Array.from({ length: 20 }, (_, question) =>
        ["koed", "full-history", "no-history"].map((arm) => ({
          history,
          questionId: `q${question}`,
          arm,
          metric: question < 2 ? "tau_norm" : "llm_judge_score",
          score: 0 as number | null
        }))
      ).flat()
    ),
    quality: histories.map((history) => ({
      history,
      ability: "ALL",
      n: 20,
      koed: 0,
      "full-history": 0,
      "no-history": 0,
      delta: 0
    }))
  };
}

describe("explicit private benchmark catalogue index", () => {
  it("separates latest attempts, structurally validated completion and declared assessment", async () => {
    const f = await fixture(),
      first = await f.entry("first");
    first.assessment = {
      state: "accepted",
      reference: await f.artifact("review.json", {
        review: "accepted with historical gaps"
      })
    };
    const newer = await f.entry("newer", {
      status: "partial",
      attempted_at: "2026-01-03T00:00:00Z",
      completed_at: undefined
    });
    const result = await f.load([first, newer]);
    expect(result.tracks[0]).toMatchObject({
      latest_attempt: "newer",
      latest_completed_result: "first",
      latest_validated_result: "first",
      latest_assessed_result: "first"
    });
    expect(result.entries.find((entry) => entry.id === "first")).toMatchObject({
      structural_validation: "validated",
      declared_assessment: "accepted",
      metrics: { summary: null }
    });
    expect(JSON.stringify(result)).not.toContain(f.root);
  });

  it("does not promote an accepted historical review into producer validation or invent metrics", async () => {
    const f = await fixture(),
      entry = await f.entry("legacy", { producer: "historical-assessment-v1" });
    entry.assessment = {
      state: "accepted",
      reference: await f.artifact("assessment.json", { score: 999 })
    };
    const result = await f.load([entry]);
    expect(result.entries[0]).toMatchObject({
      structural_validation: "unvalidated",
      declared_assessment: "accepted",
      metrics: null
    });
    expect(result.tracks[0]).toMatchObject({
      latest_validated_result: null,
      latest_assessed_result: "legacy"
    });
  });

  it("retains changed, wrong-sized and mismatched artifacts as invalid attempts", async () => {
    const f = await fixture(),
      changed = await f.entry("changed"),
      sized = await f.entry("sized"),
      mismatched = await f.entry("mismatched");
    changed.report.sha256 = "b".repeat(64);
    sized.report.bytes += 1;
    mismatched.setup = await f.artifact("wrong-setup.json", {
      schemaVersion: "koed-beam-pilot-run-v1",
      runId: "other",
      setupHash: "a".repeat(64),
      status: "completed",
      setup: {}
    });
    const result = await f.load([changed, sized, mismatched]);
    expect(result.entries.map((entry) => entry.structural_validation)).toEqual([
      "invalid",
      "invalid",
      "invalid"
    ]);
    expect(result.tracks[0]?.latest_validated_result).toBeNull();
  });

  it("rejects traversal, unknown roots, symlinks and directories without reading their content", async () => {
    const f = await fixture(),
      traversal = await f.entry("traversal"),
      unknown = await f.entry("unknown"),
      linked = await f.entry("linked"),
      directory = await f.entry("directory");
    traversal.report.path = "../private.json";
    unknown.report.root = "unknown";
    await symlink(
      path.join(f.root, linked.report.path),
      path.join(f.root, "link.json")
    );
    linked.report.path = "link.json";
    await mkdir(path.join(f.root, "directory"));
    directory.report.path = "directory";
    const result = await f.load([traversal, unknown, linked, directory]);
    expect(
      result.entries.every((entry) => entry.structural_validation === "invalid")
    ).toBe(true);
    expect(JSON.stringify(result)).not.toContain("ENOENT");
  });

  it("requires strict registration schemas and regular, non-symlink configuration files", async () => {
    const f = await fixture(),
      e = await f.entry("one");
    await f.load([e]);
    await symlink(f.indexPath, path.join(f.root, "linked-index.json"));
    await expect(
      loadIndexedBenchmarkResults(
        path.join(f.root, "linked-index.json"),
        f.rootsPath
      )
    ).rejects.toThrow("Invalid or unsafe");
    await writeFile(
      f.indexPath,
      JSON.stringify({
        schema_version: "koed-benchmark-catalog-index-v1",
        entries: [{ ...e, score: 1 }]
      })
    );
    await expect(
      loadIndexedBenchmarkResults(f.indexPath, f.rootsPath)
    ).rejects.toThrow("Invalid or unsafe");
  });

  it("rejects duplicate identities, unknown references, cycles and overlapping composite leaves", async () => {
    const f = await fixture(),
      a = await f.entry("a"),
      b = await f.entry("b"),
      c = await f.entry("c");
    await expect(f.load([a, a])).rejects.toThrow(
      "Duplicate catalogue identity"
    );
    await expect(f.load([{ ...a, constituents: ["missing"] }])).rejects.toThrow(
      "Unknown lineage"
    );
    await expect(
      f.load([
        { ...a, constituents: ["b"] },
        { ...b, supersedes: ["a"] }
      ])
    ).rejects.toThrow("Cyclic");
    await expect(
      f.load([
        a,
        { ...b, constituents: ["a"] },
        { ...c, constituents: ["a", "b"] }
      ])
    ).rejects.toThrow("Overlapping composite");
    await expect(
      f.load([
        a,
        { ...b, report: a.report },
        { ...c, constituents: ["a", "b"] }
      ])
    ).rejects.toThrow("Overlapping composite");
  });

  it("keeps different models, prompts/protocols and tracks separate and rejects cross-track supersession", async () => {
    const f = await fixture(),
      a = await f.entry("a"),
      b = await f.entry("b");
    b.track = { ...b.track, model: "other-model" };
    expect((await f.load([a, b])).tracks).toHaveLength(2);
    await expect(f.load([a, { ...b, supersedes: ["a"] }])).rejects.toThrow(
      "Incompatible supersession"
    );
    b.track = { ...a.track, protocol: "tuned-prompts-v2" };
    expect((await f.load([a, b])).tracks).toHaveLength(2);
    b.track = { ...a.track, comparison_sha256: "d".repeat(64) };
    expect((await f.load([a, b])).tracks).toHaveLength(2);
    await expect(f.load([a, { ...b, supersedes: ["a"] }])).rejects.toThrow(
      "Incompatible supersession"
    );
  });

  it("does not add composite and constituent counts or reuse an invalid assessed result", async () => {
    const f = await fixture(),
      a = await f.entry("a"),
      composite = await f.entry("composite", {
        constituents: ["a"],
        producer: "historical-assessment-v1"
      });
    const result = await f.load([a, composite]);
    expect(result.entries).toHaveLength(2);
    expect(result).not.toHaveProperty("total_outcomes");
    expect(
      result.entries.find((entry) => entry.id === "composite")?.metrics
    ).toBeNull();
    a.assessment = {
      state: "rejected",
      reference: await f.artifact("reject.json", {})
    };
    expect((await f.load([a])).tracks[0]?.latest_validated_result).toBeNull();
  });

  it("validates full20 identity coverage and preserves model-scoped null metrics and provenance gaps", async () => {
    const f = await fixture(),
      report = full20(),
      entry = await f.entry("full20", {
        suite: "experience-replay",
        producer: "tb4-full20-v1"
      });
    entry.track = {
      ...entry.track,
      model: "model-a",
      instruction_condition: "cold-vs-memory"
    };
    report.summary[0]!.successRate = null;
    report.attempts[0]!.score = null as unknown as number;
    entry.report = await f.artifact("full20.json", report);
    const result = await f.load([entry]);
    expect(result.entries[0]).toMatchObject({
      structural_validation: "validated",
      metrics: { provenanceComplete: false }
    });
    const summary = result.entries[0]!.metrics!.summary as {
      model: string;
      successRate: number | null;
    }[];
    expect(summary).toHaveLength(2);
    expect(summary[0]?.successRate).toBeNull();
    expect(summary.every((row) => row.model === "model-a")).toBe(true);
    report.attempts[0] = report.attempts[1]!;
    entry.report = await f.artifact("duplicate-full20.json", report);
    expect((await f.load([entry])).entries[0]?.structural_validation).toBe(
      "invalid"
    );
    const wrongSummary = full20();
    wrongSummary.summary[0]!.passes = 1;
    entry.report = await f.artifact("wrong-summary.json", wrongSummary);
    expect((await f.load([entry])).entries[0]?.structural_validation).toBe(
      "invalid"
    );
  });

  it("validates BEAM row identities rather than accepting a completed label alone", async () => {
    const f = await fixture(),
      entry = await f.entry("beam");
    entry.report = await f.artifact("duplicate-beam.json", {
      schemaVersion: "koed-beam-pilot-report-v1",
      runId: "beam",
      setupHash: "a".repeat(64),
      status: "completed",
      rows: [
        { id: "one", questionId: "q1", arm: "koed", status: "completed" },
        { id: "two", questionId: "q1", arm: "koed", status: "completed" }
      ]
    });
    expect((await f.load([entry])).entries[0]?.structural_validation).toBe(
      "invalid"
    );
  });

  it("invalidates dependent composites but not valid successors when a constituent artifact changes", async () => {
    const f = await fixture();
    const child = await f.entry("child");
    const parent = await f.entry("parent", { constituents: ["child"] });
    const outer = await f.entry("outer", { constituents: ["parent"] });
    const successor = await f.entry("successor", { supersedes: ["child"] });
    parent.assessment = {
      state: "accepted",
      reference: await f.artifact("parent-review.json", {})
    };
    child.report.sha256 = "f".repeat(64);
    const result = await f.load([outer, parent, successor, child]);
    expect(result.entries).toHaveLength(4);
    for (const id of ["child", "parent", "outer"])
      expect(
        result.entries.find((entry) => entry.id === id)?.structural_validation
      ).toBe("invalid");
    expect(result.entries.find((entry) => entry.id === "parent")).toMatchObject(
      {
        declared_assessment: "accepted",
        metrics: { rows: 1 },
        error: "Invalid registered constituent artifacts"
      }
    );
    expect(
      result.entries.find((entry) => entry.id === "successor")
        ?.structural_validation
    ).toBe("validated");
    expect(result.tracks[0]).toMatchObject({
      latest_validated_result: "successor",
      latest_assessed_result: null
    });
  });

  it("validates the three-history composite without pooling histories or replacing null scores", async () => {
    const f = await fixture(),
      entry = await f.entry("three", { producer: "beam-three-history-v1" });
    const report = beamThreeHistory();
    report.rows[0]!.score = null;
    entry.report = await f.artifact("three-history.json", report);
    const result = await f.load([entry]);
    expect(result.entries[0]).toMatchObject({
      structural_validation: "validated",
      metrics: {
        validation: {
          histories: 3,
          sourceQuestions: 60,
          outcomes: 180,
          null_scores: 1
        },
        resources: null
      }
    });
    const quality = result.entries[0]!.metrics!.quality as {
      mean_validation: Record<string, string>;
    }[];
    expect(quality).toHaveLength(3);
    expect(quality[0]?.mean_validation.koed).toBe("incomplete");
    expect(result.entries[0]?.metrics).not.toHaveProperty("overall_mean");
    expect(result.entries[0]?.metrics?.interpretation).toContain("tau_norm");
  });

  it("rejects duplicated, incomplete, nonnumeric and inconsistent three-history reports", async () => {
    const f = await fixture(),
      entry = await f.entry("three", { producer: "beam-three-history-v1" });
    const duplicate = beamThreeHistory();
    duplicate.rows[0] = duplicate.rows[1]!;
    const incomplete = beamThreeHistory();
    incomplete.rows.pop();
    const inconsistent = beamThreeHistory();
    inconsistent.quality[0]!.koed = 0.5;
    const nonnumeric = beamThreeHistory();
    nonnumeric.rows[0]!.score = "unknown" as unknown as number;
    for (const [index, report] of [
      duplicate,
      incomplete,
      inconsistent,
      nonnumeric
    ].entries()) {
      entry.report = await f.artifact(`bad-three-${index}.json`, report);
      expect((await f.load([entry])).entries[0]?.structural_validation).toBe(
        "invalid"
      );
    }
  });
});
