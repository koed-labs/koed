import { createServer } from "node:http";
import { Agent } from "undici";
import { describe, expect, it, vi } from "vitest";
import { createReplayRuntimeFetch } from "./runtime-fetch.js";

describe("trial-owned runtime HTTP transport", () => {
  it.each(["headers", "body"])(
    "enforces the configured %s idle budget on real HTTP",
    async (phase) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const server = createServer((_request, response) => {
        if (phase === "body") {
          response.writeHead(200);
          response.write("first");
        }
        timer = setTimeout(() => response.end("late"), 2_000);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve)
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No port");
      const transport = createReplayRuntimeFetch(20);
      try {
        await expect(
          (async () => {
            const result = await transport.fetchImpl(
              `http://127.0.0.1:${address.port}`
            );
            return result.text();
          })()
        ).rejects.toThrow();
      } finally {
        if (timer) clearTimeout(timer);
        await transport.close();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        );
      }
    }
  );
  it("passes the configured header/body budgets to dispatch and accepts delayed headers and body", async () => {
    const dispatch = vi.spyOn(Agent.prototype, "dispatch");
    const server = createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200);
        response.write("first");
        setTimeout(() => response.end("second"), 50);
      }, 50);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const transport = createReplayRuntimeFetch(2_000);
    try {
      const result = await transport.fetchImpl(
        `http://127.0.0.1:${address.port}`
      );
      expect(await result.text()).toBe("firstsecond");
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          headersTimeout: 2_000,
          bodyTimeout: 2_000
        }),
        expect.anything()
      );
      await expect(
        transport.fetchImpl(`http://127.0.0.1:${address.port}`, {
          signal: AbortSignal.timeout(10)
        })
      ).rejects.toThrow();
    } finally {
      await transport.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
      dispatch.mockRestore();
    }
  });
  it.each([0, -1, 0.5, Infinity])(
    "rejects an invalid transport budget %s",
    (budget) => {
      expect(() => createReplayRuntimeFetch(budget)).toThrow();
    }
  );
});
