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

function order(scores) {
  return scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
}

export function rank(queries, docs) {
  assert(docs.length >= 5);
  return queries.map((q) => order(docs.map((v) => cosineSimilarity(q, v))));
}

// Each document has two possible scores. For a given query, moving every
// member of a set down and every nonmember up minimises the number of
// members in a prefix. The worst assignments can differ by query and set.
export function mixedRankingBounds(queries, gguf, mlx, reference, labels) {
  assert(gguf.length === mlx.length && gguf.length >= 5);
  assert.equal(queries.length, reference.length);
  assert.equal(queries.length, labels.length);
  let stableTop1 = 0,
    sharedTop5Slots = 0,
    lostRelevantFirst = 0;
  const relevantRanks = [];
  for (const [i, query] of queries.entries()) {
    const pairs = gguf.map((v, j) => [
      cosineSimilarity(query, v),
      cosineSimilarity(query, mlx[j])
    ]);
    const worst = (members) =>
      order(
        pairs.map(([a, b], id) =>
          members.includes(id) ? Math.min(a, b) : Math.max(a, b)
        )
      );
    const [winner] = reference[i];
    if (worst([winner])[0] === winner) stableTop1++;
    const five = reference[i].slice(0, 5);
    sharedTop5Slots += worst(five)
      .slice(0, 5)
      .filter((id) => five.includes(id)).length;
    const relevant = labels[i];
    if (!relevant.length) continue;
    const position = worst(relevant).findIndex((id) => relevant.includes(id));
    assert(position >= 0, "Unknown document in relevance labels");
    relevantRanks.push(position + 1);
    if (relevant.includes(winner) && position > 0) lostRelevantFirst++;
  }
  return {
    queries: queries.length,
    stableTop1,
    sharedTop5Slots,
    labelled: relevantRanks.length,
    lostRelevantFirst,
    hitsAt5: relevantRanks.filter((r) => r <= 5).length,
    mrr: relevantRanks.length ? mean(relevantRanks.map((r) => 1 / r)) : null
  };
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
      // Keep misses in the denominator when approximate search stops early.
      if (pos < 0) {
        assert(
          row.length < reference[i].length,
          "Missing label in full ranking"
        );
        return [Infinity];
      }
      return [pos + 1];
    });
    result.labelled = ranks.length;
    result.hitsAt5 = ranks.filter((n) => n <= 5).length;
    result.mrr = mean(ranks.map((n) => 1 / n));
  }
  return result;
}

// Each text appears exactly once per index. Reverse its producer, keeping
// the query and tie-break order fixed, to separate preference from relevance.
export function compareMixedProducers(
  queries,
  own,
  other,
  ownInFirst,
  reference,
  labels
) {
  assert(queries.length > 0);
  assert.equal(own.length, other.length);
  assert.equal(own.length, ownInFirst.length);
  const deltas = queries.flatMap((q) =>
    own.map(
      (doc, i) => cosineSimilarity(q, doc) - cosineSimilarity(q, other[i])
    )
  );
  const evaluate = (first) => {
    const fromOwn = (i) => ownInFirst[i] === first;
    const rankings = rank(
      queries,
      own.map((v, i) => (fromOwn(i) ? v : other[i]))
    );
    return {
      stats: compare(reference, rankings, labels),
      ownHits: rankings.reduce(
        (n, row) => n + row.slice(0, 5).filter(fromOwn).length,
        0
      )
    };
  };
  const first = evaluate(true);
  const reversed = evaluate(false);
  const slots = queries.length * 10;
  return {
    mixed: first.stats,
    reversed: reversed.stats,
    preference: {
      slots,
      ownHits: first.ownHits + reversed.ownHits,
      ownMinusOtherCosine: {
        pairs: deltas.length,
        mean: mean(deltas),
        p05: percentile(deltas, 0.05),
        median: percentile(deltas, 0.5),
        p95: percentile(deltas, 0.95)
      }
    }
  };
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
  function checkShare(ownHits, slots, missing = 0) {
    assert.equal(slots, results.queries.count * 10);
    const returned = slots - missing;
    assert(returned > 0, "No mixed top-five results");
    assert(
      Math.abs(ownHits - returned / 2) <= returned * 0.05,
      "Mixed top-five producer share outside 45–55%"
    );
  }
  for (const { ownHits, slots } of [
    results.preference.gguf,
    results.preference.mlx
  ])
    checkShare(ownHits, slots);
  const baseline = results.queryVsIndex.ggufVsGguf;
  for (const producer of ["gguf", "mlx"]) {
    const bound = results.mixedBounds[producer];
    assert.equal(bound.queries, baseline.queries);
    assert.equal(bound.labelled, baseline.labelled);
    assert.equal(
      bound.stableTop1,
      baseline.queries,
      producer + " can change the first result"
    );
    assert(
      bound.sharedTop5Slots / (5 * baseline.queries) >= 0.95,
      producer + " mixed overlap below 95%"
    );
    assert(
      bound.hitsAt5 >= baseline.hitsAt5 && bound.mrr >= baseline.mrr,
      producer + " mixed relevance dropped"
    );
  }
  const allScores = Object.values(results.queryVsIndex);
  if (results.pgvector) {
    for (const mode of [
      "allExact",
      "filteredExact",
      "allHnsw",
      "filteredHnsw",
      "allLimitedHnsw",
      "filteredLimitedHnsw",
      "filteredIterativeHnsw"
    ]) {
      const entry = results.pgvector.cases[mode];
      assert(entry, "Missing pgvector comparison " + mode);
      const { scores, ownHits } = entry;
      for (const query of ["gguf", "mlx"]) {
        let missing = 0;
        for (const index of ["gguf", "mlx", "mixed", "reversed"]) {
          const stats = scores[query + "-" + index];
          const key = mode + " " + query + " " + index;
          assert.equal(stats?.queries, baseline.queries, key);
          if (
            mode.endsWith("LimitedHnsw") ||
            mode === "filteredIterativeHnsw"
          ) {
            // The fixed filtered scan measures how often filtering leaves
            // fewer than five hits. Iterative search must fill every slot.
            if (mode !== "filteredLimitedHnsw")
              assert.equal(stats.underfilled, 0, key);
            if (index === "mixed" || index === "reversed")
              missing += stats.missingSlots;
            assert.equal(stats.vsExact?.top1Matches, baseline.queries, key);
            assert(stats.vsExact.top5Overlap >= 0.95, key);
          }
          allScores.push(stats);
        }
        checkShare(ownHits[query], results.queries.count * 10, missing);
      }
    }
  }
  for (const stats of allScores) {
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
