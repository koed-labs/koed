import assert from "node:assert/strict";
import test from "node:test";
import {
  screenTiming,
  summarize,
  assertParity,
  agreement,
  compare,
  rank,
  validate
} from "./metrics.mjs";

function axis(n) {
  const v = Array(1024).fill(0);
  v[n] = 1;
  return v;
}

test("rejects incompatible or malformed vectors", () => {
  for (const input of [[1], Array(1024).fill(0), Array(1024).fill(NaN)])
    assert.throws(() => validate(input));
  assert.throws(() => agreement([axis(0)], []));
});

test("compares aligned vectors and counts low agreement", () => {
  const stats = agreement([axis(0), axis(1)], [axis(0), axis(2)]);
  assert.equal(stats.mean, 0.5);
  assert.equal(stats.min, 0);
  assert.equal(stats.below099, 1);
});

test("ranks by cosine with stable ties and separates overlap from relevance", () => {
  const docs = [0, 1, 2, 3, 4, 5].map(axis);
  const original = rank([axis(0)], docs);
  const shifted = rank([axis(5)], docs);
  assert.deepEqual(shifted, [[5, 0, 1, 2, 3, 4]]);
  assert.deepEqual(compare(original, shifted, [[0]]), {
    queries: 1,
    top1Matches: 0,
    top5Overlap: 0.8,
    labelled: 1,
    hitsAt5: 1,
    mrr: 0.5
  });
  assert.deepEqual(compare(original, original), {
    queries: 1,
    top1Matches: 1,
    top5Overlap: 1
  });
});

test("pools elapsed time and counts input tokens across runs", () => {
  assert.throws(() => summarize([]));
  const summary = summarize([
    { ms: 1, tokens: 10 },
    { ms: 9, tokens: 20 }
  ]);
  assert.equal(summary.requests, 2);
  assert.equal(summary.tokensPerSecond, 3000);
  assert.equal(summary.p95, 9);
});
test("rejects contract regressions despite high cosine", () => {
  const result = {
    tokenization: {
      matches: 1,
      total: 1,
      roundTrips: [1, 1],
      sameChunks: true
    },
    documents: { min: 1 },
    queries: { min: 1 },
    batchVsSingle: { mlx: { min: 1 } },
    queryVsIndex: {
      ggufVsGguf: {
        queries: 1,
        top1Matches: 1,
        top5Overlap: 1,
        hitsAt5: 1,
        mrr: 1
      }
    }
  };
  assertParity(result);
  result.tokenization.sameChunks = false;
  assert.throws(() => assertParity(result));
});

test("flags a reversed batch lead even when the first pair strongly favors MLX", () => {
  const run = (kind, tokensPerSecond, endRssMiB) => ({
    kind,
    batch: { tokensPerSecond },
    endRssMiB
  });
  const runs = [
    run("gguf", 100, 1600),
    run("mlx", 200, 700),
    run("mlx", 99, 700),
    run("gguf", 100, 1550)
  ];
  const summary = { gguf: { query: { p95: 30 } }, mlx: { query: { p95: 60 } } };
  assert.deepEqual(screenTiming({ runs, summary }), {
    batchFasterInBothOrders: false,
    queryP95BelowDouble: false,
    childRssLowerInBothOrders: true
  });
  assert.throws(() => screenTiming({ runs: runs.slice(1), summary }));
});
