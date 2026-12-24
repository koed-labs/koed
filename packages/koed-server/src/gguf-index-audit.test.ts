import { describe, expect, it } from "vitest";
import { describeGgufAudit, parseGgufAudit } from "./gguf-index-audit.js";
import { canonicalProcessing } from "./mlx-migration.js";

describe("stopped GGUF source coverage", () => {
  const fingerprint = "a".repeat(64);
  const valid = fingerprint + ":3:4:1:2:3:1:1";
  it("counts compatible historical sources separately and reports only aggregate evidence", () => {
    const snapshot = parseGgufAudit(valid);
    const report = describeGgufAudit(snapshot);
    expect(report).toMatchObject({
      verified: 3,
      eligible: 7,
      historical: 4,
      blocked: 6,
      unverified: 0,
      unsupported: 1,
      invalid: 2,
      incomplete: 3,
      team: 1,
      claims: 1
    });
    expect(JSON.stringify(report)).not.toContain(fingerprint);
  });
  it.each([
    valid + ":0",
    valid.slice(1),
    valid.slice(0, -1),
    valid + "e3",
    valid + "\n",
    valid + "-1"
  ])("rejects malformed aggregate fields", (value) => {
    expect(() => parseGgufAudit(value)).toThrow();
  });
  it("matches launcher handling of generated Docker defaults without admitting native overrides", () => {
    const docker = "/opt/llama.cpp/llama-server";
    const generated = {
      EMBEDDING_LLAMA_SERVER_BINARY: docker,
      LLAMA_SERVER_BINARY: docker,
      EMBEDDING_MODEL_KEY: "qwen3-0.6b"
    };
    expect(canonicalProcessing(generated)).toBe(true);
    for (const key of Object.keys(generated))
      expect(canonicalProcessing({ ...generated, [key]: "custom" })).toBe(
        false
      );
    expect(
      canonicalProcessing({
        ...generated,
        KOED_EMBEDDING_LLAMA_SERVER_BIN: docker
      })
    ).toBe(false);
  });
  it.each(["LLAMA_N_UBATCH", "EMBEDDING_LLAMA_N_UBATCH"])(
    "requires the qualified microbatch for %s even with a default alias",
    (key) => {
      const defaults = {
        LLAMA_N_UBATCH: "512",
        EMBEDDING_LLAMA_N_UBATCH: "512"
      };
      expect(canonicalProcessing({ [key]: " 512 " })).toBe(true);
      expect(canonicalProcessing({ [key]: " " })).toBe(true);
      expect(canonicalProcessing({ [key]: "256" })).toBe(false);
      expect(canonicalProcessing({ ...defaults, [key]: "8192" })).toBe(false);
    }
  );
  it("rejects unqualified text splitting settings", () => {
    expect(canonicalProcessing({})).toBe(true);
    expect(canonicalProcessing({ EMBEDDING_MAX_TEXT_CHARS: "300" })).toBe(
      false
    );
    expect(canonicalProcessing({ EMBEDDING_MAX_REQUEST_CHARS: "500" })).toBe(
      false
    );
  });
});
