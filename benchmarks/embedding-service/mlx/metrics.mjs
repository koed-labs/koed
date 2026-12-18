import assert from "node:assert/strict";
import {
  cosineSimilarity,
  percentile
} from "../../../scripts/embedding-acceleration-benchmark-lib.mjs";

export const mean = (values) =>
  values.reduce((a, b) => a + b, 0) / values.length;

export function validate(vector) {
  assert.equal(vector.length, 1024);
  assert(
    vector.every(Number.isFinite) &&
      Math.abs(Math.hypot(...vector) - 1) < 0.001,
    "Expected a unit vector"
  );
  return vector;
}

export function agreement(a, b) {
  assert.equal(a.length, b.length);
  const values = a.map((v, i) => cosineSimilarity(validate(v), validate(b[i])));
  return {
    count: values.length,
    min: Math.min(...values),
    median: percentile(values, 0.5),
    mean: mean(values),
    below099: values.filter((x) => x < 0.99).length
  };
}

export function rank(queries, docs) {
  assert(docs.length >= 5);
  return queries.map((q) =>
    docs
      .map((v, i) => ({ i, score: cosineSimilarity(q, v) }))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map(({ i }) => i)
  );
}

export function compare(reference, current, labels) {
  assert.equal(reference.length, current.length);
  const result = {
    queries: current.length,
    top1Matches: current.filter((r, i) => r[0] === reference[i][0]).length,
    top5Overlap: mean(
      current.map(
        (r, i) =>
          r.slice(0, 5).filter((id) => reference[i].slice(0, 5).includes(id))
            .length / 5
      )
    )
  };
  if (labels) {
    const ranks = current.flatMap((row, i) => {
      if (!labels[i].length) return [];
      const pos = row.findIndex((id) => labels[i].includes(id));
      assert(pos >= 0);
      return [pos + 1];
    });
    result.labelled = ranks.length;
    result.hitsAt5 = ranks.filter((n) => n <= 5).length;
    result.mrr = mean(ranks.map((n) => 1 / n));
  }
  return result;
}

export function summarize(samples) {
  assert(samples.length && samples.every((s) => s.ms > 0 && s.tokens > 0));
  const ms = samples.map((s) => s.ms);
  const elapsedMs = ms.reduce((a, b) => a + b, 0);
  const tokens = samples.reduce((a, b) => a + b.tokens, 0);
  return {
    requests: samples.length,
    elapsedMs,
    tokens,
    p50: percentile(ms, 0.5),
    p95: percentile(ms, 0.95),
    tokensPerSecond: (1000 * tokens) / elapsedMs
  };
}
export function assertParity(results) {
  const { matches, total, roundTrips, sameChunks } = results.tokenization;
  assert.equal(matches, total);
  assert.deepEqual(roundTrips, [total, total]);
  assert(sameChunks);
  for (const stats of Object.values(results.batchVsSingle))
    assert(stats.min >= 0.9999);
  for (const stats of [results.documents, results.queries])
    assert(stats.min >= 0.99);
  const baseline = results.queryVsIndex.ggufVsGguf;
  for (const stats of Object.values(results.queryVsIndex)) {
    assert.equal(stats.top1Matches, baseline.queries);
    assert(stats.top5Overlap >= 0.95);
    assert(stats.hitsAt5 >= baseline.hitsAt5 && stats.mrr >= baseline.mrr);
  }
}

// A short single-machine comparison is only a development screen. Report
// each condition independently so mixed results never imply release approval.
export function screenTiming({ runs, summary }) {
  assert.deepEqual(
    runs.map((run) => run.kind),
    ["gguf", "mlx", "mlx", "gguf"]
  );
  const pairs = [
    [runs[0], runs[1]],
    [runs[3], runs[2]]
  ];
  return {
    batchFasterInBothOrders: pairs.every(
      ([gguf, mlx]) => mlx.batch.tokensPerSecond > gguf.batch.tokensPerSecond
    ),
    queryP95BelowDouble: summary.mlx.query.p95 < summary.gguf.query.p95 * 2,
    childRssLowerInBothOrders: pairs.every(
      ([gguf, mlx]) => mlx.endRssMiB > 0 && mlx.endRssMiB < gguf.endRssMiB
    )
  };
}
