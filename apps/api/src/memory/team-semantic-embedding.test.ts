import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mlxCheckpointHash,
  mlxModelKey,
  DEFAULT_EMBEDDING_MODEL_KEY
} from "@koed-labs/shared";
import { embedTeamSemanticQuery } from "./team-semantic-embedding.js";

describe("Team embedding identity", () => {
  afterEach(() => vi.unstubAllEnvs());
  const query = (expected: string, actual: string, artifactHash?: string) => {
    vi.stubEnv("EMBEDDING_MODEL", expected);
    return embedTeamSemanticQuery("test", async () =>
      Response.json({
        model: actual,
        dimensions: 1024,
        vectors: [Array(1024).fill(1 / 32)],
        artifactHash
      })
    );
  };
  it("rejects equal-width vectors in either direction and missing MLX provenance", async () => {
    const gguf = DEFAULT_EMBEDDING_MODEL_KEY;
    await expect(query(gguf, mlxModelKey, mlxCheckpointHash)).rejects.toThrow(
      "invalid response"
    );
    await expect(query(mlxModelKey, gguf)).rejects.toThrow("invalid response");
    await expect(query(mlxModelKey, mlxModelKey)).rejects.toThrow(
      "invalid response"
    );
    await expect(
      query(mlxModelKey, mlxModelKey, "0".repeat(64))
    ).rejects.toThrow("invalid response");
    const old = await query(gguf, gguf);
    const current = await query(mlxModelKey, mlxModelKey, mlxCheckpointHash);
    expect(current.version).not.toBe(old.version);
  });
});
