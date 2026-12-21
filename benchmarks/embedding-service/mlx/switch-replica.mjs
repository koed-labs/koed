// Use the same authenticated relay and Worker exchange as the API tests.
// Only the blank receiver lives in this disposable installer's cluster.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveKoedServerPaths } from "../../../packages/koed-server/dist/paths.js";
import {
  startLocalPostgresRuntime,
  stopLocalPostgresRuntime
} from "../../../packages/koed-server/dist/local-postgres-runtime.js";
import { createSmokeApiToken } from "../../../scripts/bundled-local-smoke-lib.mjs";

export async function prepareReplica({ context, deps, withDatabase }) {
  const { env, root, koedHome } = context;
  const home = realpathSync(koedHome);
  assert.equal(dirname(home), realpathSync(resolve(root, "scratch")));
  assert.match(home, /\/mlx-smoke-[a-zA-Z0-9]{6}$/);
  const paths = resolveKoedServerPaths(env);
  assert.equal(paths.postgresDataDir, resolve(home, "data/postgres"));
  const bin = realpathSync(resolve(home, "runtime/postgres/bin"));
  assert(bin.startsWith(home + "/runtime/native/"));
  const local = { ...env, KOED_POSTGRES_BIN_DIR: bin };
  const startup = startLocalPostgresRuntime(paths, local);
  const url = startup.env.DATABASE_URL;
  const peerId = context.id + "-peer";
  const read = () =>
    withDatabase(
      url,
      async (client) =>
        (
          await client.query(`
    select m.id, m.memory_event_id as event, m.source_chunk_index,
      m.local_processing_contract, q.status,
      md5(m::text || m.xmin::text || v.xmin::text || encode(vector_send(v.embedding),'hex')) as fingerprint
    from memory_embeddings m join memory_embeddings_1024 v on v.memory_embedding_id=m.id
    left join local_work_queue q on q.job_name='embed-source' and q.data->>'sourceId'=m.memory_event_id::text
    where m.pds_embedding_receipt is not null order by m.source_chunk_index`)
        ).rows
    );
  let original;
  let token;
  try {
    assert(startup.ok && startup.started, startup.status.message);
    const run = spawnSync(
      "pnpm",
      [
        "--filter",
        "@koed-labs/api",
        "exec",
        "vitest",
        "run",
        "src/personal-device-sync/embedding-exchange.test.ts"
      ],
      {
        cwd: root,
        env: {
          ...env,
          PDS_EXCHANGE_TEST_DATABASE_URL: url,
          KOED_TEST_PDS_SWITCH_HOME: home,
          TMPDIR: env.HOME
        },
        timeout: 90000,
        encoding: "utf8"
      }
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0, (run.stderr + run.stdout).slice(-1750));
    original = await read();
    assert.deepEqual(
      original.map((row) => row.source_chunk_index),
      [0, 1]
    );
    assert(
      original.every(
        (row) =>
          row.event === original[0].event &&
          row.local_processing_contract === null &&
          row.status === null
      )
    );
    // Bind a separate test API Token to the synthetic receiver. The local
    // writer's token must never expose the receiver's Personal Memory.
    await withDatabase(url, async (client) => {
      const result = await client.query(
        "update users set email=$1 where id=(select owner_user_id from memory_events where id=$2) and email like '%@example.test'",
        ["smoke-" + peerId + "@koed.local", original[0].event]
      );
      assert.equal(result.rowCount, 1);
    });
  } finally {
    if (startup.started) assert(stopLocalPostgresRuntime(paths, local).ok);
  }
  return {
    async checkRows() {
      assert.deepEqual(
        await read(),
        original,
        "Peer chunks changed or work rescheduled"
      );
    },
    async checkRecall(post, model) {
      // First startup generates the test home's API Token pepper.
      token ??= await createSmokeApiToken({
        deps,
        context: { ...context, id: peerId, env: { ...env } }
      });

      const result = await post(
        "search",
        {
          query: "The fixture build uses a local embedding service.",
          retrieval_scope: "personal",
          limit: 5
        },
        token
      );
      assert.equal(result.embeddingModel, model);
      assert(
        result.vectorHitsCount >= 2,
        "Both verified peer chunks should participate in Recall"
      );
      assert.deepEqual(
        new Set(result.hits.map((hit) => hit.sourceId)),
        new Set([original[0].event])
      );
    }
  };
}
