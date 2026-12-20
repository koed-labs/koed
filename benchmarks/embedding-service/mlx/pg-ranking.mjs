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
  const queries = { gguf: a.questions, mlx: b.questions };
  const indexes = {
    gguf: () => "gguf",
    mlx: () => "mlx",
    mixed: (i) => (i % 2 === 1 ? "gguf" : "mlx"),
    reversed: (i) => (i % 2 === 0 ? "gguf" : "mlx")
  };
  const engines = { gguf: a, mlx: b };
  const layouts = Object.fromEntries(
    Object.entries(indexes).map(([name, owner]) => [
      name,
      unique.map((i) => engines[owner(i)].documents[i])
    ])
  );
  return pgIndexes(queries, layouts, labels, reference, (name, id) =>
    name === "mixed" || name === "reversed" ? indexes[name](unique[id]) : null
  );
}

export async function pgIndexes(queries, layouts, labels, reference, owner) {
  const excluded = Object.values(queries).flat();
  const count = reference[0].length;
  const efSearch = Math.max(64, count + excluded.length);
  const limitedEfSearch = 16;
  assert(count > limitedEfSearch && efSearch <= 1000);
  const pool = createDbPool({ connectionString: testDatabase() });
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
    for (const [name, docs] of Object.entries(layouts)) {
      assert.equal(docs.length, count);
      await client.query("truncate pg_temp.arena");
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
            ...(owner
              ? {
                  ownHits: Object.fromEntries(
                    Object.keys(queries).map((k) => [k, 0])
                  )
                }
              : {})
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
            if (breadth) {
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
            if (owner)
              for (const row of ranks)
                result.ownHits[producer] += row
                  .slice(0, 5)
                  .filter((id) => owner(name, id) === producer).length;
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
