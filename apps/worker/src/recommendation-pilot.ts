import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  advanceRecommendationPilot,
  beginRecommendationPilot,
  pauseRecommendationPilot,
  createDbPool,
  eraseRecommendationPilot,
  recommendationTokenHash,
  type DbPool,
  type RecommendationPilotScan
} from "@koed-labs/db";
import { createEnvelopeEncryptionProviderFromEnvironment } from "@koed-labs/shared";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function pilotOptions(args: string[], environment: NodeJS.ProcessEnv) {
  const { values } = parseArgs({
    args,
    options: {
      scan: { type: "boolean" },
      pause: { type: "boolean" },
      erase: { type: "boolean" },
      "user-id": { type: "string" },
      "project-id": { type: "string", multiple: true }
    }
  });
  const ownerUserId = values["user-id"]?.toLowerCase();
  const token = environment.KOED_RECOMMENDATIONS_API_TOKEN;
  const pepper = environment.KOED_RECOMMENDATIONS_API_TOKEN_PEPPER;
  const database = environment.KOED_RECOMMENDATIONS_DATABASE_URL;
  if (
    !ownerUserId ||
    !uuid.test(ownerUserId) ||
    !token ||
    !pepper ||
    !database ||
    [values.scan, values.pause, values.erase].filter(Boolean).length !== 1
  )
    throw new Error(
      "Explicit owner, credentials and one operation are required"
    );
  const url = new URL(database);
  if (
    !["postgresql:", "postgres:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.username ||
    !url.password ||
    !url.port ||
    !/^\/[a-zA-Z0-9_-]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("An explicit loopback PostgreSQL URL is required");
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  const connectionString = url.toString();
  const access = {
    ownerUserId,
    tokenHash: recommendationTokenHash(pepper, token)
  };
  const projectIds = [
    ...new Set(values["project-id"]?.map((id) => id.toLowerCase()))
  ];
  if (values.erase || values.pause) {
    if (projectIds.length) throw new Error("Pause and erase are owner-wide");
    return values.erase
      ? { operation: "erase" as const, connectionString, access }
      : { operation: "pause" as const, connectionString, access };
  }
  if (
    !projectIds.length ||
    projectIds.length > 16 ||
    projectIds.some((id) => !uuid.test(id))
  )
    throw new Error("Select named Projects");
  const key = environment.KOED_RECOMMENDATIONS_DATA_ENCRYPTION_KEY;
  const provider = createEnvelopeEncryptionProviderFromEnvironment({
    environment: { API_DATA_ENCRYPTION_KEY: key }
  });
  if (!key || !provider) throw new Error("Local protected storage is required");
  const indexKey = createHmac("sha256", key)
    .update("koed/recommendations/index/v1")
    .digest();
  return {
    operation: "scan" as const,
    connectionString,
    scan: { ...access, projectIds, provider, indexKey }
  };
}

// Isolated, explicitly invoked maintenance. No client, embedding, capture,
// queue or model runtime starts with this entry point.
export async function runPilot(
  pool: DbPool,
  scan: RecommendationPilotScan,
  signal: AbortSignal
) {
  const start = performance.now();
  let pages = 0;
  let processed = 0;
  if (signal.aborted) return { phase: "pending", pages, processed };
  const runId = await beginRecommendationPilot(pool, scan);
  while (
    !signal.aborted &&
    pages < 1000 &&
    performance.now() - start < 60_000
  ) {
    const result = await advanceRecommendationPilot(pool, scan, runId);
    pages++;
    processed += result.processed;
    if (result.phase === "complete")
      return {
        phase: result.phase,
        pages,
        processed,
        requests: result.requests,
        conflicts: result.conflicts,
        candidates: result.ranked.length
      };
    if (result.phase === "partial")
      return {
        phase: result.phase,
        pages,
        processed,
        gaps: result.gaps,
        limitExceeded: result.limitExceeded
      };
    await delay(25);
  }
  return { phase: "pending", pages, processed };
}

async function main() {
  const options = pilotOptions(process.argv.slice(2), process.env);
  const pool = createDbPool({ connectionString: options.connectionString });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    if (options.operation === "pause") {
      await pauseRecommendationPilot(pool, options.access);
      console.log(JSON.stringify({ phase: "paused" }));
    } else if (options.operation === "erase") {
      await eraseRecommendationPilot(pool, options.access);
      console.log(JSON.stringify({ phase: "erased" }));
    } else {
      const result = await runPilot(pool, options.scan, controller.signal);
      console.log(JSON.stringify(result));
      if (result.phase !== "complete") process.exitCode = 2;
    }
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await pool.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main().catch(() => {
    // Driver and parser errors may contain connection details or private inputs.
    console.error(
      "Recommendation pilot unavailable. Check local authority, migration, keys and explicit scope."
    );
    process.exitCode = 1;
  });
}
