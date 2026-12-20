import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";
import test from "node:test";
import { batchStats, fixture, passes } from "./cuda-screen.mjs";

function axis(i) {
  const v = Array(1024).fill(0);
  v[i] = 1;
  return v;
}

test("CUDA export refuses stored, timed or alternate inputs before starting a runtime", () => {
  for (const flag of [
    "--stored",
    "--timed",
    "--near-ties",
    "--pgvector",
    "--staged"
  ]) {
    const result = spawnSync(
      process.execPath,
      ["run.mjs", "--swift", "--cuda-fixture", flag],
      { cwd: import.meta.dirname, encoding: "utf8", input: "" }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Use --cuda-fixture only/);
    assert.equal(result.stdout, "");
  }
});

test("a low cosine and a ranking change are distinct failures", () => {
  const docs = Array.from({ length: 6 }, (_, i) => axis(i));
  const shifted = axis(0);
  shifted[0] = Math.sqrt(1 - 0.02 ** 2);
  shifted[1] = 0.02;
  const report = batchStats(
    [axis(0), axis(0)],
    [shifted, axis(5)],
    { cuda: docs },
    [[0], [0]]
  );
  assert.deepEqual(report.below, [0, 1]);
  assert.deepEqual(report.changes.cuda.changed, [1]);
  assert.equal(report.changes.cuda.top1Matches, 1);
  assert.equal(report.changes.cuda.passes, false);
});

test("keep the strict first result and relevance even at the top-five boundary", () => {
  const base = { queries: 12, hitsAt5: 11, mrr: 0.8 };
  const ok = { ...base, top1Matches: 12, top5Overlap: 0.95 };
  assert(passes(ok, base));
  for (const change of [
    { top1Matches: 11 },
    { top5Overlap: 0.94 },
    { hitsAt5: 10 },
    { mrr: 0.79 }
  ]) {
    assert(!passes({ ...ok, ...change }, base));
  }
});

test("duplicate texts share one label and rotate through all three producers", () => {
  const docs = ["a", "b", "a", "c", "d", "e"];
  const samples = Object.fromEntries(
    ["gguf", "mlx", "cuda"].map((name, i) => [
      name,
      { questions: [axis(0)], documents: docs.map(() => axis(i)) }
    ])
  );
  const { byText, unique, indexes } = fixture(docs, [[2]], samples, "combined");
  assert.deepEqual(byText, [[0]]);
  assert.deepEqual(unique, [0, 1, 3, 4, 5]);
  for (let i = 0; i < unique.length; i++) {
    const owners = [0, 1, 2].map((n) => indexes["rotation" + n][i].indexOf(1));
    assert.deepEqual(owners.sort(), [0, 1, 2]);
    assert.notEqual(indexes.ggufCuda0[i], indexes.ggufCuda1[i]);
  }
});
