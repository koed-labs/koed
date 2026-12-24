// Offline comparison of fixed synthetic samples. No hosted eligibility is granted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import console from "node:console";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { formatEmbeddingRetrievalQuery } from "../../../packages/shared/dist/index.js";
import { normalizeVector } from "../../../apps/embedding-service/dist/vectors.js";
import {
  retrievalArenaCases,
  retrievalArenaCorpus,
  retrievalArenaDatasetHash
} from "../../../packages/evals/dist/retrieval-arena/cases.js";
import { cosineSimilarity as cosine } from "../../../scripts/embedding-acceleration-benchmark-lib.mjs";
import {
  agreement,
  compare,
  compareMixedProducers,
  mixedRankingBounds,
  rank,
  validate
} from "./metrics.mjs";
import { nearTies } from "./near-ties.mjs";

const engines = ["gguf", "mlx", "cuda"];
const runs = [
  "repeat",
  "forward2",
  "reverse2",
  "forward4",
  "reverse4",
  "forward8",
  "reverse8",
  "repeat4"
];
const mapValues = (obj, fn) =>
  Object.fromEntries(Object.entries(obj).map(([key, v]) => [key, fn(v, key)]));
const limits = {
  paired: 0.99,
  batch: 0.9999,
  top1: 1,
  top5: 0.95,
  ownShare: [0.45, 0.55]
};

export function checkInput(input, baseline, local, cuda) {
  const hash = createHash("sha256").update(input).digest("hex");
  const { docs, queries, special, pin, sha } = JSON.parse(input);
  assert.equal(baseline.dataset, retrievalArenaDatasetHash);
  assert.equal(baseline.fixture, "arena-and-near-ties");
  assert.deepEqual(docs, [
    ...retrievalArenaCorpus.map((d) => d.text),
    ...nearTies.flatMap((t) => t.docs)
  ]);
  assert.deepEqual(
    queries,
    [...retrievalArenaCases, ...nearTies].map((c) =>
      formatEmbeddingRetrievalQuery(c.question)
    )
  );
  assert.equal(special.length, 5);
  assert.equal(local.labels.length, queries.length);
  const evidence = cuda.evidence;
  for (const x of [local, baseline.results, evidence])
    assert.equal(x.inputSha256, hash, "Mismatched fixture");
  assert.equal(sha, baseline.ggufSha256);
  assert.equal(evidence.model, sha);
  assert.equal(evidence.runtime, pin.sha256);
  assert.match(evidence.gpu, /NVIDIA/);
  assert.match(evidence.server, /^[0-9a-f]{64}$/);
  assert.equal(evidence.manifest, pin.manifestSha256);
  assert.deepEqual(evidence.source, pin.llamaCpp);
  assert.match(evidence.offload, /^offloaded ([1-9]\d*)\/\1 layers to GPU$/i);
  assert.deepEqual(Object.keys(cuda.batches).sort(), [...runs].sort());
  const total = docs.length + queries.length + special.length + 1;
  for (const e of [local.gguf, local.mlx, cuda]) {
    assert.equal(e.documents.length, docs.length);
    assert.equal(e.questions.length, queries.length);
    assert.equal(e.ids.length, total);
    assert.equal(e.roundTrips, total);
    assert(isDeepStrictEqual(e.ids, local.gguf.ids), "Token mismatch");
  }
  assert(local.gguf.chunks.length > 1);
  assert.deepEqual(local.gguf.chunks, local.mlx.chunks);
  assert.deepEqual(
    local.gguf.chunks.map((x) => x.text),
    cuda.pieces
  );
  const vectors = (rows) =>
    rows.map((v) => {
      assert(Array.isArray(v) && v.every(Number.isFinite));
      return validate(normalizeVector(v));
    });
  cuda.questions = vectors(cuda.questions);
  cuda.documents = vectors(cuda.documents);
  cuda.batches = mapValues(cuda.batches, (rows) => {
    assert.equal(rows.length, queries.length);
    return vectors(rows);
  });
  return { docs, total };
}

export function batchStats(reference, batch, indexes, labels) {
  const stats = agreement(reference, batch);
  const below = reference.flatMap((q, i) =>
    cosine(q, batch[i]) < limits.batch ? [i] : []
  );
  const changes = mapValues(indexes, (docs) => {
    const single = rank(reference, docs);
    const current = rank(batch, docs);
    const changed = single.flatMap((row, i) =>
      row.slice(0, 5).some((id) => !current[i].slice(0, 5).includes(id))
        ? [i]
        : []
    );
    const baseline = compare(single, single, labels);
    const score = compare(single, current, labels);
    return { ...score, changed, passes: passes(score, baseline) };
  });
  return { ...stats, below, changes };
}

export function passes(score, baseline) {
  return (
    score.top1Matches === limits.top1 * baseline.queries &&
    score.top5Overlap >= limits.top5 - 1e-12 &&
    score.hitsAt5 >= baseline.hitsAt5 &&
    score.mrr >= baseline.mrr - 1e-12
  );
}

export function fixture(docs, labels, samples, subset) {
  const arenaDocs = retrievalArenaCorpus.length;
  const arenaQueries = retrievalArenaCases.length;
  function select(rows, split) {
    if (subset === "arena") return rows.slice(0, split);
    if (subset === "ties") return rows.slice(split);
    return rows;
  }
  const unique = select(
    docs.map((_, i) => i),
    arenaDocs
  ).filter((i) => docs.indexOf(docs[i]) === i);
  const byText = select(labels, arenaQueries).map((row) =>
    row.map((i) => {
      const id = unique.indexOf(docs.indexOf(docs[i]));
      assert(id >= 0, "Missing relevance label");
      return id;
    })
  );
  const queries = mapValues(samples, (e) => select(e.questions, arenaQueries));
  const indexes = mapValues(samples, (e) => unique.map((i) => e.documents[i]));
  for (const local of ["gguf", "mlx"]) {
    for (const parity of [0, 1]) {
      indexes[local + "Cuda" + parity] = unique.map(
        (i) => samples[i % 2 === parity ? local : "cuda"].documents[i]
      );
    }
  }
  for (const shift of [0, 1, 2]) {
    indexes["rotation" + shift] = unique.map(
      (i, j) => samples[engines[(j + shift) % 3]].documents[i]
    );
  }
  const reference = rank(queries.gguf, indexes.gguf);
  return { queries, indexes, unique, reference, byText };
}

function evaluate({ queries, indexes, unique, reference, byText }, check) {
  const baseline = compare(reference, reference, byText);
  const reversals = [];
  const scores = mapValues(queries, (rows, producer) =>
    mapValues(indexes, (docs, name) => {
      const ranking = rank(rows, docs);
      const score = compare(reference, ranking, byText);
      check(passes(score, baseline), producer + "-" + name);
      for (const [i, [first]] of ranking.entries()) {
        const [old] = reference[i];
        if (first === old) continue;
        reversals.push({
          producer,
          name,
          query: i,
          old: unique[old],
          first: unique[first],
          oldMargin:
            cosine(queries.gguf[i], indexes.gguf[old]) -
            cosine(queries.gguf[i], indexes.gguf[first]),
          newMargin: cosine(rows[i], docs[first]) - cosine(rows[i], docs[old]),
          bothInFive:
            ranking[i].slice(0, 5).includes(old) &&
            reference[i].slice(0, 5).includes(first)
        });
      }
      return score;
    })
  );
  const mixed = {};
  for (const [a, b] of [
    ["gguf", "cuda"],
    ["mlx", "cuda"],
    ["cuda", "gguf"],
    ["cuda", "mlx"]
  ]) {
    const { preference } = compareMixedProducers(
      queries[a],
      indexes[a],
      indexes[b],
      unique.map((i) => i % 2 === 0),
      reference,
      byText
    );
    const share = preference.ownHits / preference.slots;
    check(
      share >= limits.ownShare[0] && share <= limits.ownShare[1],
      a + "-" + b + " share"
    );
    const bounds = mixedRankingBounds(
      queries[a],
      indexes[a],
      indexes[b],
      reference,
      byText
    );
    check(
      passes(
        {
          ...bounds,
          top1Matches: bounds.stableTop1,
          top5Overlap: bounds.sharedTop5Slots / (5 * reference.length)
        },
        baseline
      ),
      a + "-" + b + " bounds"
    );
    mixed[a + "-" + b] = { preference, bounds };
  }
  return { unique: unique.length, baseline, scores, reversals, mixed };
}

async function main() {
  const work = process.env.MLX_BENCH_DIR;
  assert(work, "Set MLX_BENCH_DIR");
  const read = (file) => readFileSync(resolve(work, file + ".json"), "utf8");
  const load = (file) => JSON.parse(read(file));
  const baseline = load("baseline"),
    local = load("local"),
    cuda = load("cuda");
  const { docs, total } = checkInput(read("input"), baseline, local, cuda);
  const samples = { gguf: local.gguf, mlx: local.mlx, cuda };
  const failures = [];
  const check = (ok, label) => {
    if (!ok) failures.push(label);
  };
  const paired = {};
  for (const name of ["gguf", "mlx"]) {
    const sample = local[name];
    const documents = agreement(sample.documents, cuda.documents);
    const queries = agreement(sample.questions, cuda.questions);
    paired[name] = { documents, queries, batch: sample.batchCheck };
    check(
      Math.min(documents.min, queries.min) >= limits.paired,
      name + " cosine"
    );
    check(sample.batchCheck.min >= limits.batch, name + " batch");
  }
  const results = {};
  const combined = fixture(docs, local.labels, samples, "combined");
  for (const subset of ["arena", "ties", "combined"]) {
    const data =
      subset === "combined"
        ? combined
        : fixture(docs, local.labels, samples, subset);
    results[subset] = evaluate(data, (ok, label) =>
      check(ok, subset + " " + label)
    );
  }
  const { queries, indexes, reference, byText } = combined;
  const batches = mapValues(cuda.batches, (batch, name) => {
    const stats = batchStats(cuda.questions, batch, indexes, byText);
    check(stats.min >= limits.batch, name + " cosine");
    for (const [key, score] of Object.entries(stats.changes)) {
      check(score.passes, name + " ranking " + key);
    }
    return stats;
  });
  const repeat4 = agreement(cuda.batches.forward4, cuda.batches.repeat4);
  check(repeat4.min >= limits.batch, "repeat four");
  const { pgIndexes } = await import("./pg-ranking.mjs");
  const pg = await pgIndexes(queries, indexes, byText, reference);
  for (const [mode, { scores }] of Object.entries(pg.cases)) {
    for (const [key, score] of Object.entries(scores)) {
      if (score.vsExact) {
        check(
          score.vsExact.top1Matches === reference.length &&
            score.vsExact.top5Overlap >= limits.top5 - 1e-12 &&
            score.underfilled === 0,
          mode + " " + key + " vs exact"
        );
      } else check(passes(score, results.combined.baseline), mode + " " + key);
    }
  }
  console.log(
    JSON.stringify(
      {
        baseline,
        evidence: cuda.evidence,
        limits,
        tokenMatches: total,
        paired,
        batches,
        repeat4,
        results,
        pg,
        failures
      },
      null,
      2
    )
  );
  if (failures.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
