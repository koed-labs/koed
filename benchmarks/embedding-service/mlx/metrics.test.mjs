import assert from "node:assert/strict";
import test from "node:test";
import {
  compareMixedProducers,
  mixedRankingBounds,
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

test("a missing labelled hit in a truncated search contributes zero reciprocal rank", () => {
  const reference = [
    [0, 1, 2, 3, 4, 5],
    [0, 1, 2, 3, 4, 5]
  ];
  const truncated = reference.map((row) => row.slice(0, 5));
  const stats = compare(reference, truncated, [[0], [5]]);
  assert.equal(stats.labelled, 2);
  assert.equal(stats.hitsAt5, 1);
  assert.equal(stats.mrr, 0.5);
});

test("balances document assignment and detects a producer preference with stable ties", () => {
  const own = Array(10).fill(axis(0));
  const other = Array(10).fill(axis(1));
  const mask = own.map((_, i) => i % 2 === 0);
  const queries = [axis(0)];
  const ref = rank(queries, own);
  const paired = (docs) =>
    compareMixedProducers(queries, own, docs, mask, ref, [[0]]);
  const neutral = paired(own);
  assert.equal(neutral.preference.ownHits, 5);
  assert.equal(neutral.preference.ownMinusOtherCosine.mean, 0);
  assert.deepEqual(neutral.reversed, neutral.mixed);
  const biased = paired(other);
  assert.equal(biased.preference.ownHits, 10);
  assert.equal(biased.preference.ownMinusOtherCosine.p05, 1);
  assert.equal(biased.reversed.hitsAt5, 0);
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
    queries: { min: 1, count: 1 },
    preference: {
      gguf: { ownHits: 5, slots: 10 },
      mlx: { ownHits: 5, slots: 10 }
    },
    mixedBounds: Object.fromEntries(
      ["gguf", "mlx"].map((key) => [
        key,
        {
          queries: 1,
          stableTop1: 1,
          sharedTop5Slots: 5,
          labelled: 1,
          hitsAt5: 1,
          mrr: 1
        }
      ])
    ),
    batchVsSingle: { mlx: { min: 1 } },
    queryVsIndex: {
      ggufVsGguf: {
        queries: 1,
        labelled: 1,
        top1Matches: 1,
        top5Overlap: 1,
        hitsAt5: 1,
        mrr: 1
      }
    }
  };
  assertParity(result);
  result.mixedBounds.mlx.stableTop1 = 0;
  assert.throws(() => assertParity(result), /mlx.*first/);
  result.mixedBounds.mlx.stableTop1 = 1;
  result.mixedBounds.gguf.sharedTop5Slots = 4;
  assert.throws(() => assertParity(result), /gguf.*overlap/);
  result.mixedBounds.gguf.sharedTop5Slots = 5;
  result.preference.mlx.ownHits = 6;
  assert.throws(() => assertParity(result), /producer share/);
  result.preference.mlx.ownHits = 5;
  const scores = {};
  for (const query of ["gguf", "mlx"])
    for (const index of ["gguf", "mlx", "mixed", "reversed"])
      scores[query + "-" + index] = { ...result.queryVsIndex.ggufVsGguf };
  const cases = {};
  for (const mode of ["allExact", "filteredExact", "allHnsw", "filteredHnsw"])
    cases[mode] = globalThis.structuredClone({
      scores,
      ownHits: { gguf: 5, mlx: 5 }
    });
  result.pgvector = { cases };
  assert.throws(() => assertParity(result), /allLimitedHnsw/);
  for (const mode of [
    "allLimitedHnsw",
    "filteredLimitedHnsw",
    "filteredIterativeHnsw"
  ]) {
    cases[mode] = globalThis.structuredClone(cases.allHnsw);
    for (const stats of Object.values(cases[mode].scores)) {
      stats.vsExact = { top1Matches: 1, top5Overlap: 1 };
      stats.underfilled = 0;
      stats.missingSlots = 0;
    }
  }
  const recovered = cases.filteredIterativeHnsw.scores["mlx-mixed"];
  recovered.underfilled = 1;
  assert.throws(() => assertParity(result), /filteredIterativeHnsw mlx mixed/);
  recovered.underfilled = 0;
  recovered.vsExact.top5Overlap = 0.8;
  assert.throws(() => assertParity(result), /filteredIterativeHnsw mlx mixed/);
  recovered.vsExact.top5Overlap = 1;
  assertParity(result);
  const limited = cases.filteredLimitedHnsw.scores["mlx-mixed"];
  // Five own hits out of nine returned slots would pass if the missing
  // slot were incorrectly counted as a hit from the other producer.
  limited.missingSlots = 1;
  limited.underfilled = 1;
  assert.throws(() => assertParity(result), /producer share/);
  limited.missingSlots = 0;
  limited.underfilled = 0;
  limited.vsExact.top5Overlap = 0.8;
  assert.throws(() => assertParity(result), /filteredLimitedHnsw mlx mixed/);
  limited.vsExact.top5Overlap = 1;
  limited.vsExact.top1Matches = 0;
  assert.throws(() => assertParity(result), /filteredLimitedHnsw mlx mixed/);
  limited.vsExact.top1Matches = 1;
  cases.filteredHnsw.ownHits.gguf = 6;
  assert.throws(() => assertParity(result), /producer share/);
  cases.filteredHnsw.ownHits.gguf = 5;
  cases.filteredExact.scores["mlx-reversed"].hitsAt5 = 0;
  assert.throws(() => assertParity(result));
  cases.filteredExact.scores["mlx-reversed"].hitsAt5 = 1;
  delete cases.allHnsw.scores["gguf-mlx"];
  assert.throws(() => assertParity(result), /allHnsw gguf mlx/);
  delete result.pgvector;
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

test("per-query mixed ranking bounds agree with exhaustive document assignments, including ties", () => {
  // Two orthogonal queries and six documents give 64 possible indexes.
  const queries = [axis(0), axis(1)];
  const docs = [0, 1, 2, 3, 4, 5].map(axis);
  const alternative = [2, 1, 2, 3, 0, 1].map(axis);
  const labels = [[0, 3], [1]];
  const reference = rank(queries, docs);
  const indexes = Array.from({ length: 64 }, (_, mask) =>
    rank(
      queries,
      docs.map((v, i) => (mask & (1 << i) ? alternative[i] : v))
    )
  );
  const bounds = mixedRankingBounds(
    queries,
    docs,
    alternative,
    reference,
    labels
  );
  let stable = 0,
    shared = 0,
    hits = 0,
    rr = 0;
  for (const [i, row] of reference.entries()) {
    const rankings = indexes.map((index) => index[i]);
    stable += Number(rankings.every((r) => r[0] === row[0]));
    shared += Math.min(
      ...rankings.map(
        (r) => r.slice(0, 5).filter((id) => row.slice(0, 5).includes(id)).length
      )
    );
    const worst = Math.max(
      ...rankings.map((r) => r.findIndex((id) => labels[i].includes(id)) + 1)
    );
    hits += Number(worst <= 5);
    rr += 1 / worst;
  }
  assert.equal(bounds.stableTop1, stable);
  assert.equal(bounds.sharedTop5Slots, shared);
  assert.equal(bounds.hitsAt5, hits);
  assert.equal(bounds.mrr, rr / labels.length);
  assert.equal(bounds.lostRelevantFirst, 1);
});

test("a change between equally relevant hits is separate from a lost relevant hit", () => {
  const q = [axis(0)];
  const docs = [0, 1, 2, 3, 4].map(axis);
  const alt = [1, 0, 2, 3, 4].map(axis);
  const bounds = mixedRankingBounds(q, docs, alt, rank(q, docs), [[0, 1]]);
  assert.equal(bounds.stableTop1, 0);
  assert.equal(bounds.lostRelevantFirst, 0);
  assert.equal(bounds.sharedTop5Slots, 5);
  assert.equal(bounds.hitsAt5, 1);
});
