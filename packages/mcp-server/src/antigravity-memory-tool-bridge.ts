import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import {
  createMcpHandler,
  Server,
  type Tool
} from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { z } from "zod";
import type {
  CodexAppServerDynamicToolCall,
  CodexAppServerDynamicToolResponse,
  CodexAppServerDynamicToolSpec
} from "./codex-app-server-runner.js";

export const antigravityMemoryToolServer = "koed_memory";
const host = "127.0.0.1";
const route = "/mcp";
const maxBodyBytes = 64 * 1024;
const inputSchema = z.object({ type: z.literal("object") }).passthrough();

export interface AntigravityMemoryTools {
  specs: readonly CodexAppServerDynamicToolSpec[];
  invoke: (
    call: CodexAppServerDynamicToolCall
  ) => Promise<CodexAppServerDynamicToolResponse>;
}

async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startAntigravityMemoryToolBridge(
  { specs, invoke }: AntigravityMemoryTools,
  deadline: number
) {
  const validator = new AjvJsonSchemaValidator();
  const tools = new Map(
    specs.map((spec) => {
      const schema = inputSchema.parse(spec.inputSchema);
      const tool: Tool = {
        name: spec.name,
        description: spec.description,
        inputSchema: schema
      };
      return [
        spec.name,
        { spec, tool, validate: validator.getValidator(schema) }
      ] as const;
    })
  );
  const id = randomUUID();
  const authorization = `Bearer ${randomBytes(32).toString("base64url")}`;
  const credential = Buffer.from(authorization);
  let closed = false;
  let pending = Promise.resolve();
  let requests = 0;
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: antigravityMemoryToolServer, version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    server.setRequestHandler("tools/list", () => ({
      tools: [...tools.values()].map(({ tool }) => tool)
    }));
    server.setRequestHandler("tools/call", async ({ params }, ctx) => {
      const entry = tools.get(params.name);
      const args = params.arguments ?? {};
      const error = (text: string) => ({
        isError: true,
        content: [{ type: "text" as const, text }]
      });
      if (!entry || !entry.validate(args).valid)
        return error("Invalid Koed Memory Answer tool or arguments.");

      // The shared evidence and budget ledger is mutable within one attempt.
      const result = pending.then(async () => {
        if (closed || ctx.mcpReq.signal.aborted || Date.now() >= deadline)
          return error("The Koed Memory Answer attempt is no longer active.");
        try {
          const observation = await invoke({
            threadId: id,
            turnId: id,
            callId: randomUUID(),
            namespace: entry.spec.namespace,
            tool: params.name,
            arguments: args
          });
          return {
            isError: !observation.success,
            content: [{ type: "text" as const, text: observation.text }]
          };
        } catch {
          return error("The Koed Memory Answer tool failed.");
        }
      });
      pending = result.then(() => undefined);
      return result;
    });
    return server;
  });
  let authority = "";
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000 },
    (request, response) => {
      const token = Buffer.from(request.headers.authorization ?? "");
      if (
        request.url !== route ||
        request.headers.host !== authority ||
        request.headers.origin !== undefined ||
        token.length !== credential.length ||
        !timingSafeEqual(token, credential)
      ) {
        response.writeHead(403).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405, { allow: "POST" }).end();
        return;
      }
      if (closed || Date.now() >= deadline || requests >= 8) {
        response.writeHead(503).end();
        return;
      }
      requests += 1;
      const abort = new AbortController();
      response.once("close", () => abort.abort());
      void (async () => {
        try {
          const body = await readBody(request);
          if (body === null) {
            response.writeHead(413).end();
            return;
          }
          const headers = new Headers();
          for (const name of [
            "accept",
            "content-type",
            "mcp-protocol-version",
            "mcp-method",
            "mcp-name"
          ]) {
            const value = request.headers[name];
            if (typeof value === "string") headers.set(name, value);
          }
          const result = await handler.fetch(
            new Request(`http://${authority}${route}`, {
              method: "POST",
              headers,
              body,
              signal: abort.signal
            })
          );
          const payload = Buffer.from(await result.arrayBuffer());
          response.writeHead(result.status, Object.fromEntries(result.headers));
          response.end(payload);
        } catch {
          if (!response.headersSent) response.writeHead(500);
          response.end();
        } finally {
          requests -= 1;
        }
      })();
    }
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Antigravity Memory Answer tool bridge has no address.");
    authority = `${host}:${address.port}`;
    return {
      url: `http://${authority}${route}`,
      authorization,
      close: async () => {
        closed = true;
        const stopped = new Promise<void>((resolve) =>
          server.close(() => resolve())
        );
        server.closeAllConnections();
        await Promise.all([stopped, handler.close(), pending]);
      }
    };
  } catch (error) {
    server.close();
    await handler.close();
    throw error;
  }
}
