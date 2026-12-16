import assert from "node:assert/strict";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { hashValue } from "../benchmark/provenance.js";
import { assertNoSymlinkComponents } from "../experience-replay/artifacts.js";

export const comparisonArms = ["koed-curated-only", "mempalace"] as const;
const pilotResult = z.object({
  spec: z
    .object({
      suite: z.literal("curated-comparison"),
      version: z.literal(1),
      assertionPassages: z.literal("authorized-hydration-v1")
    })
    .passthrough(),
  questions: z.array(z.object({ id: z.string().min(1) })).min(1),
  results: z.array(
    z
      .object({
        id: z.string().min(1),
        product: z.enum(comparisonArms),
        grade: z.object({ passed: z.boolean() })
      })
      .passthrough()
  )
});

export function summarizeCuratedComparison(value: unknown) {
  const run = pilotResult.parse(value);
  const arms = comparisonArms;
  const questionIds = new Set(run.questions.map((question) => question.id));
  assert.equal(questionIds.size, run.questions.length);
  const keys = new Set<string>();
  for (const row of run.results) {
    assert(
      arms.some((arm) => arm === row.product),
      "Unknown comparison arm"
    );
    const key = JSON.stringify([row.id, row.product]);
    assert(questionIds.has(row.id), "Question is outside the frozen pilot");
    assert(!keys.has(key), "Duplicate product result for a question");
    keys.add(key);
  }
  assert.equal(
    keys.size,
    questionIds.size * arms.length,
    "Incomplete paired results"
  );
  return {
    setup: run.spec,
    rows: run.results.map((row) => ({
      ...row,
      id: `${row.product}:${row.id}`,
      questionId: row.id,
      status: "completed" as const
    })),
    summary: {
      expected: keys.size,
      questions: questionIds.size,
      products: arms.map((product) => ({
        product,
        passed: run.results.filter(
          (row) => row.product === product && row.grade.passed
        ).length,
        attempted: questionIds.size
      }))
    }
  };
}

export async function publishCuratedComparisonReport(directory: string) {
  const root = resolve(directory);
  const resultPath = join(root, "results.json");
  const setupPath = join(root, "setup.json");
  await assertNoSymlinkComponents(resultPath);
  await assertNoSymlinkComponents(setupPath);
  const result = summarizeCuratedComparison(
    JSON.parse(await readFile(resultPath, "utf8"))
  );
  const runId = basename(root);
  const setupHash = hashValue(result.setup);
  assert.equal(
    hashValue(JSON.parse(await readFile(setupPath, "utf8"))),
    setupHash
  );
  const startedAt = (await lstat(setupPath)).mtime.toISOString();
  const endedAt = (await lstat(resultPath)).mtime.toISOString();
  assert(Date.parse(endedAt) >= Date.parse(startedAt));
  await save(join(root, "native-report.json"), {
    schemaVersion: "koed-reference-memory-report-v1",
    runId,
    setupHash,
    status: "completed",
    summary: result.summary,
    rows: result.rows
  });
  await save(join(root, "reference-run.json"), {
    schemaVersion: "koed-reference-memory-run-v1",
    runId,
    setupHash,
    status: "completed",
    startedAt,
    endedAt,
    setup: result.setup
  });
  return result.summary;
}

async function save(path: string, value: unknown) {
  const text = JSON.stringify(value, null, 2) + "\n";
  try {
    await writeFile(path, text, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await assertNoSymlinkComponents(path);
    assert.equal(
      await readFile(path, "utf8"),
      text,
      "Comparison report changed"
    );
  }
}
