#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { LocalAiRuntimeClient } from "./local-runtime-client.js";
import { logger } from "./logger.js";
import { createKoedMcpServer } from "./mcp-server-factory.js";

const command = process.argv.slice(2).find((value) => !value.startsWith("--"));

if (command === "doctor") {
  try {
    const client = new LocalAiRuntimeClient();
    const readinessOnly = process.argv.includes("--readiness");
    const [capabilities, accessCheck] = await Promise.all([
      client.capabilities(),
      client.callTool(
        "memory_access_check",
        {
          include_notes: !readinessOnly,
          include_lcm_pending_count: !readinessOnly
        },
        { cwd: process.cwd() },
        AbortSignal.timeout(10_000)
      )
    ]);
    console.log(
      JSON.stringify({ ok: true, capabilities, accessCheck }, null, 2)
    );
    process.exit(0);
  } catch (error) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        },
        null,
        2
      )
    );
    process.exit(1);
  }
}

if (command) {
  console.error(`Unknown koed MCP command: ${command}`);
  process.exit(1);
}

// A stdio connection is pinned to one server instance, so capability-gated
// tools can register after the handshake (tools/list_changed). Bounding the
// wait keeps a busy Local AI Runtime from timing out the client's connect.
const STDIO_CAPABILITY_WAIT_MS = 2_000;

const handle = serveStdio(
  (context) =>
    createKoedMcpServer(context, {
      capabilityWaitMs: STDIO_CAPABILITY_WAIT_MS
    }),
  {
    legacy: "serve",
    onerror: (error) => logger.error({ err: error }, "koed MCP transport error")
  }
);

logger.info("koed MCP v2 stdio adapter connected");

let stopping = false;
const stop = async (exitCode: number) => {
  if (stopping) return;
  stopping = true;
  logger.info("koed MCP v2 stdio adapter shutting down");
  await handle.close();
  process.exit(exitCode);
};

process.once("SIGINT", () => void stop(130));
process.once("SIGTERM", () => void stop(143));
