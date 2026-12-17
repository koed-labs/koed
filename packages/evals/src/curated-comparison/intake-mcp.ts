import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { memoryServerInstructions } from "@koed-labs/mcp-server";
import { memoryIntakeProposeInputSchema } from "@koed-labs/mcp-server/runtime-contracts";
import type { z } from "zod";

export type IntakeArguments = z.output<typeof memoryIntakeProposeInputSchema>;

const toolName = "memory_intake_propose";

export async function createIntakeMcp(
  description: string,
  submit: (input: IntakeArguments) => Promise<Record<string, unknown>>
) {
  const server = new McpServer(
    { name: "koed-benchmark-intake", version: "1.0.0" },
    { instructions: memoryServerInstructions }
  );
  server.registerTool(
    toolName,
    { description, inputSchema: memoryIntakeProposeInputSchema },
    async (input) => {
      const result = await submit(input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }
  );
  const client = new Client(
    { name: "koed-benchmark-native-tool-relay", version: "1.0.0" },
    { capabilities: {} }
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    if (tools.length !== 1 || tools[0]?.name !== toolName)
      throw new Error("Benchmark intake tool is unavailable");
    const { name, inputSchema } = tools[0];
    return {
      tool: { name, description: tools[0].description ?? "", inputSchema },
      instructions: client.getInstructions() ?? "",
      async call(call: { tool: string; arguments: unknown }) {
        if (
          call.tool !== name ||
          !call.arguments ||
          typeof call.arguments !== "object" ||
          Array.isArray(call.arguments)
        )
          return { success: false, text: "Invalid intake tool call" };
        const result = await client.callTool({
          name,
          arguments: call.arguments as Record<string, unknown>
        });
        const text = (Array.isArray(result.content) ? result.content : [])
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\n");
        return { success: result.isError !== true, text };
      },
      async close() {
        await client.close();
        await server.close();
      }
    };
  } catch (error) {
    await client.close();
    await server.close();
    throw error;
  }
}
