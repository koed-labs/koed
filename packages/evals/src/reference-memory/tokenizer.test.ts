import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { countReferenceTextTokens } from "./tokenizer.js";

const python = process.env.KOED_REFERENCE_TOKENIZER_PYTHON;
const cacheDirectory = process.env.KOED_REFERENCE_TOKENIZER_CACHE;
const integration = python && cacheDirectory ? it : it.skip;

describe("reference caller text token counts", () => {
  it("fails closed when the pinned tokenizer process cannot run", async () => {
    await expect(
      countReferenceTextTokens({
        python: "/nonexistent/koed-tokenizer-python",
        cacheDirectory: "/nonexistent/koed-tokenizer-cache",
        model: "gpt-6-luna",
        encoding: "o200k_base",
        texts: ["Hello, world!"]
      })
    ).rejects.toThrow("Pinned offline tokenizer failed");
  });

  integration(
    "counts multilingual and literal special-token text with the real pinned library",
    async () => {
      const result = await countReferenceTextTokens({
        python: python!,
        cacheDirectory: cacheDirectory!,
        model: "gpt-6-luna",
        encoding: "o200k_base",
        texts: [
          "",
          "Hello, world!",
          "antidisestablishmentarianism",
          "\u65e5\u672c\u8a9e",
          "<|endoftext|>"
        ]
      });
      expect(result.texts.map((text) => text.tokens)).toEqual([0, 4, 6, 2, 7]);
      expect(result.texts[0]!.sha256).toBe(
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
      );
      expect(result).toMatchObject({
        libraryVersion: "0.12.0",
        modelMapping: "unknown",
        modelEncoding: null,
        scope: "caller-text-only",
        requestContextAdmission: "unknown",
        specialTokenPolicy: "literal-text"
      });
    }
  );

  integration(
    "records a supported library mapping without asserting complete-request admission",
    async () => {
      const result = await countReferenceTextTokens({
        python: python!,
        cacheDirectory: cacheDirectory!,
        model: "gpt-4o",
        encoding: "o200k_base",
        texts: ["Hello, world!"]
      });
      expect(result).toMatchObject({
        modelMapping: "library-mapped",
        modelEncoding: "o200k_base",
        requestContextAdmission: "unknown"
      });
      const otherEncoding = await countReferenceTextTokens({
        python: python!,
        cacheDirectory: cacheDirectory!,
        model: "gpt-4o",
        encoding: "o200k_harmony",
        texts: ["<|endoftext|>"]
      });
      expect(otherEncoding.modelMapping).toBe("different-encoding");
      expect(otherEncoding.texts[0]!.tokens).toBe(7);
      expect(otherEncoding.encodingDefinitionSha256).not.toBe(
        result.encodingDefinitionSha256
      );
    }
  );

  integration("rejects an empty cache without fetching ranks", async () => {
    const empty = await mkdtemp(join(tmpdir(), "koed-tokenizer-test-"));
    try {
      await expect(
        countReferenceTextTokens({
          python: python!,
          cacheDirectory: empty,
          model: "gpt-6-luna",
          encoding: "o200k_base",
          texts: ["Hello, world!"]
        })
      ).rejects.toThrow("Pinned offline tokenizer failed");
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
