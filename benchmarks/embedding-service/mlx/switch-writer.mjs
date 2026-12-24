// Run only the original embed-source handler and repository against the
// isolated current schema. The supervisor and queue still run today's code.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import process from "node:process";
import { URL, pathToFileURL } from "node:url";

const archived = (name) =>
  import(pathToFileURL(resolve(process.env.MLX_TEST_WRITER, name)).href);
const writer = await archived("apps/worker/dist/embedding-workflow.js");
const db = await archived("packages/db/dist/index.js");
export const { embedTexts, aggregateEmbeddingChunks } = writer;
export function createEmbeddingWorkflow(config) {
  const workflow = writer.createEmbeddingWorkflow(config);
  return {
    ...workflow,
    async embedSource(...args) {
      const url = new URL(config.env.databaseUrl);
      assert(["localhost", "127.0.0.1"].includes(url.hostname));
      assert.equal(url.port, process.env.MLX_TEST_PG_PORT);
      assert(!url.searchParams.has("host"));
      const pool = db.createDbPool({ connectionString: url.href });
      try {
        const repository = db.createMemorySourceRepository(pool);
        return await writer
          .createEmbeddingWorkflow({ ...config, repository: () => repository })
          .embedSource(...args);
      } finally {
        await pool.end();
      }
    }
  };
}
