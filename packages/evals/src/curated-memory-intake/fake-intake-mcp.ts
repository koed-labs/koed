#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  memoryIntakeProposeToolDescription,
  memoryServerInstructions
} from "@koed-labs/mcp-server";
import { memoryIntakeProposeInputSchema } from "@koed-labs/mcp-server/runtime-contracts";

const logPath = process.env.CURATED_MEMORY_INTAKE_LOG_PATH;

const createServer = (): McpServer => {
  const server = new McpServer(
    {
      name: "koed-curated-memory-intake-eval",
      title: "Koed Memory",
      version: "0.1.0"
    },
    {
      instructions: memoryServerInstructions,
      supportedProtocolVersions: ["2026-07-28"]
    }
  );

  server.registerTool(
    "memory_intake_propose",
    {
      title: "Propose Curated Memory",
      description: memoryIntakeProposeToolDescription,
      inputSchema: memoryIntakeProposeInputSchema
    },
    async (input) => {
      if (logPath) {
        await appendFile(
          logPath,
          `${JSON.stringify({
            toolName: "memory_intake_propose",
            arguments: input,
            observedAt: new Date().toISOString()
          })}\n`
        );
      }
      const payload = { accepted: true, status: "pending" };
      return {
        structuredContent: payload,
        content: [{ type: "text", text: JSON.stringify(payload) }]
      };
    }
  );
  return server;
};

serveStdio(() => createServer(), { legacy: "reject" });
