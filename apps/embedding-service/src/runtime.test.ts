import { describe, expect, it, vi } from "vitest";
import type { LlamaEmbeddingClient } from "./runtime.js";
import { EmbeddingRuntime } from "./runtime.js";
import type { TokenPiece } from "./llama-server.js";
import { deferred, testConfig, testLogger } from "./test-helpers.js";

class FakeLlamaServer implements LlamaEmbeddingClient {
  embedInputs: string[][] = [];

  tokenTextById = new Map<number, string>();

  isRunning(): boolean {
    return true;
  }

  async stop(): Promise<void> {
    return Promise.resolve();
  }

  pieces(text: string): string[] {
    return text
      .split(" ")
      .map((piece, index) => (index === 0 ? piece : ` ${piece}`));
  }

  async tokenize(text: string): Promise<TokenPiece[]> {
    return this.pieces(text).map((piece) => {
      const tokenId = this.tokenTextById.size;
      this.tokenTextById.set(tokenId, piece);
      return { tokenId, text: piece };
    });
  }

  async detokenize(tokenIds: number[]): Promise<string> {
    return tokenIds
      .map((tokenId) => this.tokenTextById.get(tokenId) ?? "")
      .join("");
  }

  async embed(texts: string[]): Promise<{
    vectors: number[][];
    measuredTokens: number | null;
  }> {
    this.embedInputs.push(texts);
    return {
      vectors: texts.map((_, index) => [index + 1, 1, 0]),
      measuredTokens: texts.join(" ").split(" ").length
    };
  }
}

describe("EmbeddingRuntime", () => {
  it("rejects queued requests during shutdown without reloading the model", async () => {
    const stopping = deferred();
    const server = new FakeLlamaServer();
    server.stop = vi.fn(() => stopping.promise);
    const createClient = vi.fn(() => server);
    const runtime = new EmbeddingRuntime(
      testConfig(),
      testLogger(),
      createClient
    );
    await runtime.loadEmbeddingModel();

    const shutdown = runtime.shutdownRuntime();
    const secondShutdown = runtime.shutdownRuntime();
    expect(runtime.isModelLoaded()).toBe(false);
    await expect(runtime.requireEmbeddingServer()).rejects.toThrow();
    stopping.resolve();
    await Promise.all([shutdown, secondShutdown]);
    await expect(runtime.requireEmbeddingServer()).rejects.toThrow();
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(server.stop).toHaveBeenCalledTimes(1);
    expect(runtime.embeddingServer).toBeNull();
  });

  it("stops the child created by startup that was in flight at shutdown", async () => {
    const starting = deferred();
    const server = Object.assign(new FakeLlamaServer(), {
      start: () => starting.promise,
      stop: vi.fn(async () => undefined)
    });
    const createClient = vi.fn(() => server);
    const runtime = new EmbeddingRuntime(
      testConfig(),
      testLogger(),
      createClient
    );
    const load = runtime.loadEmbeddingModel();
    const shutdown = runtime.shutdownRuntime();

    await expect(runtime.loadEmbeddingModel()).rejects.toThrow("shutting down");
    expect(server.stop).not.toHaveBeenCalled();
    starting.resolve();
    await Promise.all([load, shutdown]);
    expect(server.stop).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(runtime.isModelLoaded()).toBe(false);
  });

  it("cancels an in-flight startup at shutdown when the client supports it", async () => {
    const starting = deferred();
    const server = Object.assign(new FakeLlamaServer(), {
      start: () => starting.promise,
      shutdown: vi.fn(async () => starting.resolve()),
      stop: vi.fn(async () => undefined)
    });
    const runtime = new EmbeddingRuntime(
      testConfig(),
      testLogger(),
      () => server
    );
    const load = runtime.loadEmbeddingModel();
    await runtime.shutdownRuntime();
    await load;
    expect(server.shutdown).toHaveBeenCalledOnce();
    expect(server.stop).toHaveBeenCalledOnce();
    expect(runtime.isModelLoaded()).toBe(false);
  });

  it.each([
    { sizes: [4096, 1000, 1000, 1000], groups: [3, 1] },
    { sizes: [4095, 1000, 1000, 1000], groups: [4] },
    { sizes: Array(12).fill(682), groups: [11, 1] },
    { sizes: Array(16).fill(511), groups: [16] },
    { sizes: Array(513).fill(1), groups: [512, 1] }
  ])(
    "accounts for MLX padding, end tokens and row limits for $groups",
    async ({ sizes, groups }) => {
      const texts = sizes.map((size, i) =>
        Array(size).fill(String(i)).join(" ")
      );
      for (const mlx of [true, false]) {
        const server = new FakeLlamaServer();
        const runtime = new EmbeddingRuntime(
          testConfig({
            runtime: mlx
              ? { kind: "swift-mlx", binary: "/test" }
              : { kind: "llama-server" },
            llamaNCtx: 8192,
            llamaNBatch: 8192,
            llamaNUbatch: 8192,
            llamaBatchTokenHeadroom: 8,
            embeddingMaxTokens: 4096
          }),
          testLogger()
        );
        runtime.embeddingServer = server;
        const result = await runtime.embedText(texts, "background");
        expect(server.embedInputs.map((group) => group.length)).toEqual(
          mlx ? groups : [texts.length]
        );
        expect(server.embedInputs.flat()).toEqual(texts);
        expect(result.chunks.map((chunk) => chunk.tokenCount)).toEqual(sizes);
      }
    }
  );

  it.each([4095, 4096])(
    "recounts MLX input when trimming a %i-token slice increases its width",
    async (width) => {
      const server = new FakeLlamaServer();
      // Qwen tokenizes " revolutionary" as one token and "revolutionary"
      // as two. Model just that boundary without loading the checkpoint.
      server.pieces = (text) =>
        text.match(/hello| revolutionary|revol|utionary| a|[abcd]/g) ?? [];
      const runtime = new EmbeddingRuntime(
        testConfig({
          runtime: { kind: "swift-mlx", binary: "/test" },
          llamaNCtx: 8192,
          llamaNBatch: 8192,
          llamaNUbatch: 8192,
          llamaBatchTokenHeadroom: 8,
          embeddingMaxTokens: 4096
        }),
        testLogger()
      );
      runtime.embeddingServer = server;
      const first = "hello" + " a".repeat(4095);
      const text = first + " revolutionary" + " a".repeat(width - 1);
      const result = await runtime.embedText(
        [text, "b", "c", "d"],
        "background"
      );
      expect(
        result.chunks
          .filter((c) => c.inputIndex === 0)
          .map((c) => c.text)
          .join(" ")
      ).toBe(text);
      expect(result.chunks.map((c) => c.tokenCount)).toEqual(
        width === 4095 ? [4096, 4096, 1, 1, 1] : [4096, 4096, 1, 1, 1, 1]
      );
      for (const group of server.embedInputs) {
        const lengths = group.map((row) => server.pieces(row).length + 1);
        expect(lengths.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(
          8192
        );
        expect(Math.max(...lengths) * group.length).toBeLessThanOrEqual(16384);
      }
    }
  );

  it("leaves room for the MLX end token on a single long input", async () => {
    const server = new FakeLlamaServer();
    const runtime = new EmbeddingRuntime(
      testConfig({
        runtime: { kind: "swift-mlx", binary: "/test" },
        llamaNCtx: 8192,
        llamaNBatch: 8192,
        llamaNUbatch: 8192,
        embeddingMaxTokens: 8192
      }),
      testLogger()
    );
    runtime.embeddingServer = server;
    const result = await runtime.embedText(
      [Array(8192).fill("a").join(" ")],
      "background"
    );
    expect(result.chunks.map((chunk) => chunk.tokenCount)).toEqual([8191, 1]);
    expect(server.embedInputs).toHaveLength(2);
  });

  it("preserves chunk order and metadata", async () => {
    const fakeServer = new FakeLlamaServer();
    const runtime = new EmbeddingRuntime(testConfig(), testLogger());
    runtime.embeddingServer = fakeServer;

    const response = await runtime.embedText(
      ["one two", "three four"],
      "background"
    );

    expect(response.model).toBe("test-model");
    expect(response.dimensions).toBe(3);
    expect(response.measuredTokens).toBe(4);
    expect(fakeServer.embedInputs).toEqual([["one two", "three four"]]);
    expect(response.chunks.map((chunk) => chunk.inputIndex)).toEqual([0, 1]);
    expect(response.chunks.map((chunk) => chunk.chunkIndex)).toEqual([0, 0]);
    expect(response.chunks.map((chunk) => chunk.chunkCount)).toEqual([1, 1]);
    expect(response.chunks.map((chunk) => chunk.tokenCount)).toEqual([2, 2]);
    expect(response.chunks.map((chunk) => chunk.text)).toEqual([
      "one two",
      "three four"
    ]);
    expect(response.vectors).toHaveLength(2);
  });

  it("batches short chunks and splits long input", async () => {
    const fakeServer = new FakeLlamaServer();
    const runtime = new EmbeddingRuntime(testConfig(), testLogger());
    runtime.embeddingServer = fakeServer;

    await runtime.embedText(
      ["one two", "three four", "five six seven eight nine ten"],
      "background"
    );

    expect(fakeServer.embedInputs).toEqual([
      ["one two", "three four"],
      ["five six seven eight nine"],
      ["ten"]
    ]);
  });

  it("embeds a one-chunk query before starting the next background batch", async () => {
    const firstBatchStarted = deferred();
    const releaseFirstBatch = deferred();
    const server = new FakeLlamaServer();
    const embed = server.embed.bind(server);
    server.embed = async (texts) => {
      if (texts[0] === "one two three four five") {
        firstBatchStarted.resolve();
        await releaseFirstBatch.promise;
      }
      return embed(texts);
    };
    const runtime = new EmbeddingRuntime(testConfig(), testLogger());
    runtime.embeddingServer = server;

    const background = runtime.embedText(
      ["one two three four five", "six seven eight nine ten"],
      "background"
    );
    await firstBatchStarted.promise;
    const query = runtime.embedText(["release decision"], "interactive");
    try {
      await vi.waitFor(() =>
        expect(runtime.scheduler.snapshot().waiting_interactive).toBe(1)
      );
    } finally {
      releaseFirstBatch.resolve();
      await Promise.all([background, query]);
    }
    expect(server.embedInputs).toEqual([
      ["one two three four five"],
      ["release decision"],
      ["six seven eight nine ten"]
    ]);
  });

  it("uses detokenize for chunk text and drops empty detokenized chunks", async () => {
    class UnicodeSplitServer extends FakeLlamaServer {
      override async tokenize(): Promise<TokenPiece[]> {
        return [
          { tokenId: 101, text: "caf" },
          { tokenId: 102, text: "�" },
          { tokenId: 103, text: " " },
          { tokenId: 104, text: " " },
          { tokenId: 105, text: " lait" }
        ];
      }

      override async detokenize(tokenIds: number[]): Promise<string> {
        const mapping = new Map([
          ["101,102", "café"],
          ["103,104", "  "],
          ["105", " lait"]
        ]);
        return mapping.get(tokenIds.join(",")) ?? "";
      }
    }
    const runtime = new EmbeddingRuntime(
      testConfig({ embeddingMaxTokens: 2 }),
      testLogger()
    );
    runtime.embeddingServer = new UnicodeSplitServer();

    const chunks = await runtime.splitTextByEmbeddingTokens("café   lait", 0);

    expect(chunks.map((chunk) => chunk.text)).toEqual(["café", "lait"]);
    expect(chunks.map((chunk) => chunk.tokenCount)).toEqual([2, 1]);
    expect(chunks.map((chunk) => chunk.chunkCount)).toEqual([2, 2]);
  });

  it.each([1, 2, 3])(
    "backs off %i partial UTF-8 bytes without losing tokens",
    async (partial) => {
      const server = new FakeLlamaServer();
      const source = "x".repeat(4 - partial) + "🪻y";
      const bytes = Buffer.from(source);
      server.tokenize = async () =>
        Array.from(bytes, (tokenId) => ({
          tokenId,
          text: Buffer.from([tokenId]).toString()
        }));
      server.detokenize = async (ids) => Buffer.from(ids).toString();
      const runtime = new EmbeddingRuntime(
        testConfig({ embeddingMaxTokens: 4 }),
        testLogger()
      );
      runtime.embeddingServer = server;
      const chunks = await runtime.splitTextByEmbeddingTokens(source, 0);
      expect(chunks.map((c) => c.text)).toEqual([
        "x".repeat(4 - partial),
        "🪻",
        "y"
      ]);
      expect(chunks.map((c) => c.tokenCount)).toEqual([4 - partial, 4, 1]);
    }
  );

  it("preserves a literal replacement character and rejects lossy decoding", async () => {
    const server = new FakeLlamaServer();
    const runtime = new EmbeddingRuntime(
      testConfig({ embeddingMaxTokens: 1 }),
      testLogger()
    );
    runtime.embeddingServer = server;
    const chunks = await runtime.splitTextByEmbeddingTokens("� y", 0);
    expect(chunks.map((c) => c.text)).toEqual(["�", "y"]);
    server.detokenize = async () => "�";
    await expect(runtime.splitTextByEmbeddingTokens("x y", 0)).rejects.toThrow(
      "reconstruct"
    );
  });

  it("respects batch token headroom for splitting and groups", async () => {
    const fakeServer = new FakeLlamaServer();
    const runtime = new EmbeddingRuntime(
      testConfig({
        embeddingMaxTokens: 5,
        llamaNCtx: 100,
        llamaNBatch: 5,
        llamaBatchTokenHeadroom: 1
      }),
      testLogger()
    );
    runtime.embeddingServer = fakeServer;

    const chunks = await runtime.splitTextByEmbeddingTokens(
      "one two three four five",
      0
    );

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "one two three four",
      "five"
    ]);
    expect(chunks.map((chunk) => chunk.tokenCount)).toEqual([4, 1]);
    expect(
      runtime
        .embeddingGroups([
          {
            inputIndex: 0,
            chunkIndex: 0,
            chunkCount: 1,
            text: "a",
            tokenCount: 2
          },
          {
            inputIndex: 1,
            chunkIndex: 0,
            chunkCount: 1,
            text: "b",
            tokenCount: 3
          },
          {
            inputIndex: 2,
            chunkIndex: 0,
            chunkCount: 1,
            text: "c",
            tokenCount: 1
          }
        ])
        .map((group) => group.map((chunk) => chunk.text))
    ).toEqual([["a"], ["b", "c"]]);
  });

  it("limits embedding batches to llama-server's physical microbatch", async () => {
    const runtime = new EmbeddingRuntime(
      testConfig({
        llamaNBatch: 8192,
        llamaNUbatch: 512,
        llamaBatchTokenHeadroom: 8
      }),
      testLogger()
    );

    expect(runtime.embeddingBatchTokenLimit()).toBe(504);
  });

  it("loads llama-server clients with expected options", async () => {
    const created: unknown[] = [];
    const runtime = new EmbeddingRuntime(
      testConfig({ modelPath: "/models/embedding.gguf" }),
      testLogger(),
      (options) => {
        created.push(options);
        return new FakeLlamaServer();
      }
    );

    await runtime.loadEmbeddingModel();

    expect(created[0]).toMatchObject({
      modelPath: "/models/embedding.gguf",
      pooling: "last",
      embedding: true
    });
  });

  it("derives the default embedding model path from the supported model key", async () => {
    const created: unknown[] = [];
    const runtime = new EmbeddingRuntime(
      testConfig({ modelPath: null }),
      testLogger(),
      (options) => {
        created.push(options);
        return new FakeLlamaServer();
      }
    );

    await runtime.loadEmbeddingModel();

    expect(created[0]).toMatchObject({
      modelPath: "/models/Qwen3-Embedding-0.6B-Q8_0.gguf"
    });
  });
});
