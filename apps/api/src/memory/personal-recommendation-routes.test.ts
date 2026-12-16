import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { it, expect, vi } from "vitest";
import type { DbPool } from "@koed-labs/db";
import type { ApiRouteContext } from "../server/context.js";
import { registerPersonalRecommendationRoutes } from "./personal-recommendation-routes.js";

const read = vi.hoisted(() => vi.fn());
vi.mock("@koed-labs/db", () => ({
  readRecommendationPilot: read,
  recommendationIndexKey: () => new Uint8Array(32)
}));

const ownerUserId = randomUUID(),
  projectId = randomUUID();
const setup = (profile = "local_personal") => {
  const app = Fastify();
  const context = {
    config: { deploymentProfile: profile },
    encryption: { envelopeEncryptionProvider: {} },
    auth: {
      resolveApiTokenUser: async () => ({ id: ownerUserId }),
      hashSecret: (s: string) => (s === "personal" ? "verified" : "bad")
    },
    rateLimit: {
      memoryRead: async () => undefined,
      memoryWrite: async () => undefined
    }
  } as unknown as ApiRouteContext;
  registerPersonalRecommendationRoutes(app, context, {} as DbPool, "key");
  return app;
};
const request = {
  method: "POST",
  url: "/v1/personal/recommendations",
  headers: { authorization: "Bearer personal" },
  payload: { projectId, action: "feed" }
} as const;

it("does not register the endpoint on a hosted profile", async () => {
  const app = setup("private_vps");
  try {
    expect((await app.inject(request)).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});
it("requires a Personal token and limits actions to the authenticated owner", async () => {
  const app = setup();
  try {
    expect((await app.inject({ ...request, headers: {} })).statusCode).toBe(
      401
    );
    for (const extra of [
      { ownerUserId },
      { path: "file" },
      { action: "scan" },
      { action: "review" },
      { action: "feedback", id: "unversioned" }
    ]) {
      expect(
        (
          await app.inject({
            ...request,
            payload: { ...request.payload, ...extra }
          })
        ).statusCode
      ).toBe(400);
    }
    expect(read).not.toHaveBeenCalled();
    const result = { ownerUserId, projectId, state: "ready", cards: [] };
    read.mockResolvedValueOnce(result);
    const response = await app.inject(request);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual(result);
    expect(read).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ ownerUserId, tokenHash: "verified" }),
      request.payload
    );
    read
      .mockResolvedValueOnce({ ...result, privateText: "example" })
      .mockRejectedValueOnce(new Error("private"));
    for (let i = 0; i < 2; i++) {
      const failed = await app.inject(request);
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: "Recommendations unavailable" });
    }
  } finally {
    await app.close();
  }
});

it("requires the current runtime registration as well as the owner token for private packets", async () => {
  const app = setup();
  try {
    const approval = {
      projectId,
      fence: "a".repeat(43),
      expiresAt: new Date().toISOString()
    };
    const claim = await app.inject({
      ...request,
      payload: { ...approval, action: "claim" }
    });
    expect(claim.statusCode).toBe(403);
    const settle = await app.inject({
      ...request,
      payload: {
        ...approval,
        action: "settle",
        tokens: 123,
        votes: ["support"]
      }
    });
    expect(settle.statusCode).toBe(403);
    const confirm = await app.inject({
      ...request,
      payload: { ...approval, action: "review" }
    });
    expect(confirm.statusCode).toBe(400);
  } finally {
    await app.close();
  }
});
