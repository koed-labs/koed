// Untimed screening of the public Arena fixture. Never accept stored vectors.
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { createDbPool } from "../../../packages/db/dist/index.js";
import { compare, validate } from "./metrics.mjs";

export function testDatabase() {
  const socket = process.env.KOED_TEST_PG_SOCKET;
  const name = process.env.KOED_TEST_PG_DATABASE;
  assert(
    socket && isAbsolute(socket),
    "Provide a private PostgreSQL test socket"
  );
  assert(
    name && /^[a-z][a-z0-9_]+$/.test(name),
    "Provide an isolated test database with pgvector"
  );
  const url = new URL("postgresql://koed@localhost/" + name);
  url.port = process.env.KOED_TEST_PG_PORT ?? "5432";
  url.searchParams.set("host", socket);
  return url.href;
}

async function scan(client, queries, count, filtered, breadth, iterative) {
  await client.query(
    breadth
      ? `set local enable_seqscan=off; set local enable_indexscan=on;
         set local hnsw.ef_search=${breadth};
         set local hnsw.iterative_scan=${iterative ? "strict_order" : "off"}`
      : "set local enable_seqscan=on; set local enable_indexscan=off"
  );
  const sql = `select id from pg_temp.arena ${filtered ? "where permitted" : ""}
      order by embedding <=> $1::vector limit ${iterative ? 5 : count}`;
  const plan = await client.query("explain (format json) " + sql, [
    JSON.stringify(queries[0])
  ]);
  const scan = plan.rows[0]["QUERY PLAN"][0].Plan.Plans[0];
  if (breadth) assert.equal(scan["Index Name"], "arena_hnsw");
  else assert.equal(scan["Node Type"], "Sort");
  const rankings = [];
  for (const vector of queries) {
    const { rows } = await client.query(sql, [JSON.stringify(vector)]);
    const ids = rows.map(({ id }) => id);
    assert.equal(new Set(ids).size, ids.length, "Duplicate hits");
    // Keep the SQL limit above the candidate budget. Verify that the index
    // actually truncated the result, even before applying a scope filter.
    if (iterative) assert.equal(ids.length, 5, "Incomplete iterative scan");
    else if (breadth && breadth < count)
      assert(
        ids.length <= breadth,
        `HNSW returned ${ids.length} candidates at breadth ${breadth}`
      );
    else assert.equal(ids.length, count, "Missing hits");
    assert(
      ids.every((id) => id >= 0 && id < count),
      "Out-of-scope hit"
    );
    rankings.push(ids);
  }
  return rankings;
}

export async function pgRanking(a, b, unique, labels, reference) {
  const pool = createDbPool({ connectionString: testDatabase() });
  const queries = { gguf: a.questions, mlx: b.questions };
  const excluded = [...a.questions, ...b.questions];
  const count = unique.length;
  const efSearch = 64;
  const limitedEfSearch = 16;
  assert(count > limitedEfSearch && count + excluded.length <= efSearch);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const {
      rows: [versions]
    } =
      await client.query(`select current_setting('server_version') as postgres,
      extversion as pgvector from pg_extension where extname='vector'`);
    assert(versions, "Install pgvector in the test database");
    await client.query(`create temp table arena(id integer primary key, permitted boolean not null, embedding vector(1024) not null) on commit drop;
      create index arena_hnsw on arena using hnsw(embedding vector_cosine_ops)`);
    const cases = {};
    for (const [name, gguf] of Object.entries({
      gguf: () => true,
      mlx: () => false,
      mixed: (i) => i % 2 === 1,
      reversed: (i) => i % 2 === 0
    })) {
      await client.query("truncate pg_temp.arena");
      const docs = unique.map((i) => (gguf(i) ? a : b).documents[i]);
      for (const filtered of [false, true]) {
        const vectors = filtered ? excluded : docs;
        // Exact query copies outrank genuine hits if the filter is lost.
        await client.query(
          `insert into pg_temp.arena select
          (ord-1)::int+$2::int, $3::boolean, value::vector
          from unnest($1::text[]) with ordinality as items(value,ord)`,
          [
            vectors.map((v) => JSON.stringify(validate(v))),
            filtered ? count : 0,
            !filtered
          ]
        );
        const exact = {};
        for (const [mode, breadth] of [
          ["Exact", null],
          ["Hnsw", efSearch],
          ["LimitedHnsw", limitedEfSearch],
          ["IterativeHnsw", limitedEfSearch]
        ]) {
          const iterative = mode === "IterativeHnsw";
          if (iterative && !filtered) continue;
          const key = (filtered ? "filtered" : "all") + mode;
          const result = (cases[key] ??= {
            scores: {},
            ownHits: { gguf: 0, mlx: 0 }
          });
          for (const [producer, q] of Object.entries(queries)) {
            const ranks = await scan(
              client,
              q,
              count,
              filtered,
              breadth,
              iterative
            );
            if (mode === "Exact") exact[producer] = ranks;
            const stats = compare(reference, ranks, labels);
            if (breadth === limitedEfSearch) {
              stats.vsExact = compare(exact[producer], ranks);
              const sizes = ranks.map((row) => row.length);
              stats.minCandidates = Math.min(...sizes);
              stats.maxCandidates = Math.max(...sizes);
              stats.underfilled = sizes.filter((size) => size < 5).length;
              stats.missingSlots = sizes.reduce(
                (sum, size) => sum + Math.max(0, 5 - size),
                0
              );
            }
            result.scores[producer + "-" + name] = stats;
            if (name === "mixed" || name === "reversed")
              for (const row of ranks)
                result.ownHits[producer] += row
                  .slice(0, 5)
                  .filter(
                    (id) => gguf(unique[id]) === (producer === "gguf")
                  ).length;
          }
        }
      }
    }
    return {
      ...versions,
      efSearch,
      limitedEfSearch,
      excluded: excluded.length,
      cases
    };
  } finally {
    try {
      await client.query("rollback");
    } finally {
      client.release();
      await pool.end();
    }
  }
}
