/// <reference types="node" />
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import {
  requestProbeEmbeddings,
  windowsProbeEndpoint
} from "./native-validation-process.js";

it("uses the bound Windows port and authenticates health and inference requests", async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    req.resume();
    res.end(JSON.stringify({ data: [1] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test port");
    const lifetime = AbortSignal.timeout(3000);
    const endpoint = await windowsProbeEndpoint(
      {
        lifetime,
        closed: Promise.resolve(0),
        log: () => `server: listening on http://127.0.0.1:${address.port}\r\n`
      },
      "fixture"
    );
    expect(await requestProbeEmbeddings(endpoint, ["test"], lifetime)).toEqual({
      data: [1]
    });
    expect(requests).toEqual([
      "GET /health Bearer fixture",
      "POST /v1/embeddings Bearer fixture"
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

it("stops waiting for a Windows listener when the engine exits", async () => {
  const controller = new AbortController();
  const pending = windowsProbeEndpoint(
    {
      lifetime: controller.signal,
      closed: Promise.resolve(1),
      log: () => "starting"
    },
    "fixture"
  );
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});
