import { MlxServerClient } from "./mlx-server.js";
import { HttpError } from "./auth.js";
import { type EmbeddingServiceEnv } from "./env-config.js";
import {
  LlamaServerClient,
  type TokenPiece,
  type LlamaServerOptions
} from "./llama-server.js";
import type { EmbeddingLogger } from "./logging.js";
import { errorType, event } from "./logging.js";
import {
  EmbeddingPriorityScheduler,
  INTERACTIVE_PRIORITY,
  normalizeEmbeddingPriority
} from "./priority-scheduler.js";
import type { EmbeddedChunk, EmbedResponse } from "./schemas.js";
import {
  accelerationDescription,
  type ResolvedAcceleration
} from "./acceleration.js";

// Match Embedder.embed in Swift. Each input receives one end-of-sequence
// token before the rows are padded to the width of the longest input.
const mlxLimits = { rows: 512, tokens: 8192, paddedTokens: 16384 };

export interface ChunkCandidate {
  inputIndex: number;
  chunkIndex: number;
  chunkCount: number;
  text: string;
  tokenCount: number;
}

export interface LlamaEmbeddingClient {
  isRunning(): boolean;
  healthy?(): boolean;
  stop(): Promise<void>;
  // Stops an in-flight startup without letting it fall back to another child.
  shutdown?(): Promise<void>;
  tokenize(text: string): Promise<TokenPiece[]>;
  detokenize(tokenIds: number[]): Promise<string>;
  embed(texts: string[]): Promise<{
    vectors: number[][];
    measuredTokens: number | null;
  }>;

  acceleration?(): ResolvedAcceleration | null;
}

export class EmbeddingRuntime {
  readonly scheduler = new EmbeddingPriorityScheduler();
  embeddingServer: LlamaEmbeddingClient | null = null;

  private embeddingLoadPromise: Promise<void> | null = null;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(
    readonly config: EmbeddingServiceEnv,
    private readonly logger: EmbeddingLogger,
    private readonly createClient: (
      options: LlamaServerOptions
    ) => LlamaEmbeddingClient = (options) =>
      config.runtime.kind === "swift-mlx"
        ? new MlxServerClient(config, logger, options)
        : new LlamaServerClient(config, logger, options)
  ) {}

  embeddingBatchTokenLimit(): number {
    const headroom = Math.max(0, this.config.llamaBatchTokenHeadroom);
    return Math.max(
      1,
      Math.min(this.config.llamaNBatch, this.config.llamaNUbatch) - headroom
    );
  }

  async loadEmbeddingModel(): Promise<void> {
    if (this.shuttingDown) {
      throw new HttpError(503, "embedding service is shutting down");
    }
    if (this.embeddingServer?.isRunning()) {
      return;
    }
    if (this.embeddingLoadPromise) {
      return this.embeddingLoadPromise;
    }
    this.embeddingLoadPromise = this.loadEmbeddingModelOnce().finally(() => {
      this.embeddingLoadPromise = null;
    });
    return this.embeddingLoadPromise;
  }

  async shutdownRuntime(): Promise<void> {
    this.shuttingDown = true;
    this.shutdownPromise ??= this.stopEmbeddingModel();
    await this.shutdownPromise;
  }

  private async stopEmbeddingModel(): Promise<void> {
    // Startup may still be discovering a device or falling back to CPU. Cancel
    // it where the client supports that, so shutdown stays within the
    // supervisor's grace period, then stop whatever child remains.
    const loading = this.embeddingLoadPromise;
    if (loading)
      await this.embeddingServer?.shutdown?.().catch(() => undefined);
    await loading?.catch(() => undefined);
    const embeddingServer = this.embeddingServer;
    try {
      await embeddingServer?.stop();
    } finally {
      this.embeddingServer = null;
    }
  }

  isModelLoaded(): boolean {
    return (
      !this.shuttingDown &&
      this.embeddingServer !== null &&
      (this.embeddingServer.healthy?.() ?? this.embeddingServer.isRunning())
    );
  }

  healthQueueSnapshot() {
    return this.scheduler.snapshot();
  }

  embeddingAcceleration(): ResolvedAcceleration | null {
    return this.embeddingServer?.acceleration?.() ?? null;
  }

  modelAcceleration(): string {
    const resolved = this.embeddingAcceleration();
    if (resolved && this.config.runtime.kind === "swift-mlx")
      return "metal;runtime=swift-mlx";
    return resolved ? accelerationDescription(resolved) : "loading";
  }

  async requireEmbeddingServer(): Promise<LlamaEmbeddingClient> {
    try {
      await this.loadEmbeddingModel();
    } catch {
      throw new HttpError(503, "embedding model is still loading");
    }
    if (this.shuttingDown || !this.embeddingServer?.isRunning()) {
      throw new HttpError(503, "embedding model is still loading");
    }
    return this.embeddingServer;
  }

  async splitTextByEmbeddingTokens(
    text: string,
    inputIndex: number
  ): Promise<ChunkCandidate[]> {
    const server = await this.requireEmbeddingServer();
    const stripped = text.trim();
    const maxTokens = Math.max(
      1,
      Math.min(
        this.config.embeddingMaxTokens,
        this.config.llamaNCtx,
        this.embeddingBatchTokenLimit(),
        this.config.runtime.kind === "swift-mlx"
          ? mlxLimits.tokens - 1
          : Infinity
      )
    );
    const pieces = await server.tokenize(stripped);
    let chunks: ChunkCandidate[];
    if (pieces.length <= maxTokens) {
      chunks = [
        {
          inputIndex,
          chunkIndex: 0,
          chunkCount: 1,
          text: stripped,
          tokenCount: pieces.length
        }
      ];
    } else {
      const chunkTexts: Array<{ text: string; tokenCount: number }> = [];
      const mlx = this.config.runtime.kind === "swift-mlx";
      const appendSlices = async (
        source: string,
        tokens: TokenPiece[]
      ): Promise<void> => {
        // A token can end partway through a UTF-8 character. Both servers
        // decode partial characters as U+FFFD, which can also be literal input.
        // Accept only exact source prefixes, backing off at most three bytes.
        let offset = 0;
        for (let start = 0; start < tokens.length;) {
          const tokenIds = tokens
            .slice(start, start + maxTokens)
            .map((piece) => piece.tokenId);
          let decoded = await server.detokenize(tokenIds);
          for (
            let retry = 0;
            !decoded || !source.startsWith(decoded, offset);
            retry++
          ) {
            if (
              retry === 3 ||
              tokenIds.length === 1 ||
              !decoded.endsWith("\uFFFD")
            ) {
              throw new Error(
                "Embedding tokens do not reconstruct the source text"
              );
            }
            tokenIds.pop();
            decoded = await server.detokenize(tokenIds);
          }
          offset += decoded.length;
          start += tokenIds.length;
          const chunk = decoded.trim();
          if (!chunk) continue;
          // Swift encodes each trimmed row independently. A leading space can
          // be part of a token, so even a shorter string can cost more tokens.
          const row = mlx ? await server.tokenize(chunk) : undefined;
          if (row && row.length > maxTokens) {
            if (chunk.length >= source.length)
              throw new Error("Embedding chunk cannot fit the token limit");
            await appendSlices(chunk, row);
          } else {
            chunkTexts.push({
              text: chunk,
              tokenCount: row?.length ?? tokenIds.length
            });
          }
        }
        if (offset !== source.length) {
          throw new Error(
            "Embedding tokens do not reconstruct the source text"
          );
        }
      };
      await appendSlices(stripped, pieces);
      chunks = chunkTexts.map((chunk, index) => ({
        inputIndex,
        chunkIndex: index,
        chunkCount: chunkTexts.length,
        text: chunk.text,
        tokenCount: chunk.tokenCount
      }));
    }

    this.logger.debug("embedding text chunked", {
      event: event("embedding.text.chunked"),
      embedding: {
        input_index: inputIndex,
        chunk_count: chunks.length,
        token_count: pieces.length,
        max_tokens: maxTokens,
        n_batch: this.config.llamaNBatch,
        batch_token_headroom: this.config.llamaBatchTokenHeadroom,
        batch_token_limit: this.embeddingBatchTokenLimit()
      }
    });
    return chunks;
  }

  embeddingGroups(chunks: ChunkCandidate[]): ChunkCandidate[][] {
    const groups: ChunkCandidate[][] = [];
    let current: ChunkCandidate[] = [];
    let currentTokens = 0;
    let widest = 0;
    const batchTokenLimit = this.embeddingBatchTokenLimit();
    const mlx = this.config.runtime.kind === "swift-mlx";
    for (const chunk of chunks) {
      const rows = current.length + 1;
      const tokens = currentTokens + chunk.tokenCount;
      const exceedsMlxLimits =
        mlx &&
        (rows > mlxLimits.rows ||
          tokens + rows > mlxLimits.tokens ||
          (Math.max(widest, chunk.tokenCount) + 1) * rows >
            mlxLimits.paddedTokens);
      if (current.length && (tokens > batchTokenLimit || exceedsMlxLimits)) {
        groups.push(current);
        current = [];
        currentTokens = 0;
        widest = 0;
      }
      current.push(chunk);
      currentTokens += chunk.tokenCount;
      widest = Math.max(widest, chunk.tokenCount);
    }
    if (current.length > 0) {
      groups.push(current);
    }
    return groups;
  }

  async embedText(
    texts: string[],
    requestedPriority: string | null
  ): Promise<EmbedResponse> {
    await this.requireEmbeddingServer();
    const priority = normalizeEmbeddingPriority(requestedPriority);
    const singleInteractiveInput =
      priority === INTERACTIVE_PRIORITY && texts.length === 1;
    const chunks: ChunkCandidate[] = [];
    let embedded:
      | Awaited<ReturnType<LlamaEmbeddingClient["embed"]>>
      | undefined;
    for (const [inputIndex, text] of texts.entries()) {
      const input = await this.scheduledSlot(
        singleInteractiveInput ? "interactive query" : "tokenization",
        priority,
        async () => {
          const chunks = await this.splitTextByEmbeddingTokens(
            text,
            inputIndex
          );
          return {
            chunks,
            embedded:
              singleInteractiveInput && chunks.length === 1
                ? await this.embedGroup(chunks)
                : undefined
          };
        }
      );
      chunks.push(...input.chunks);
      embedded = input.embedded;
    }
    const { vectors, measuredTokens } =
      embedded ?? (await this.scheduledEmbeddings(chunks, priority));
    const dimensions = vectors[0]?.length ?? 0;
    if (dimensions !== this.config.expectedDimensions) {
      throw new Error(
        `model returned ${dimensions} dimensions; expected ${this.config.expectedDimensions}`
      );
    }
    const embeddedChunks: EmbeddedChunk[] = chunks.map((chunk, index) => ({
      inputIndex: chunk.inputIndex,
      chunkIndex: chunk.chunkIndex,
      chunkCount: chunk.chunkCount,
      tokenCount: chunk.tokenCount,
      text: chunk.text,
      vector: vectors[index] ?? []
    }));
    return {
      model: this.config.modelName,
      dimensions,
      measuredTokens,
      vectors,
      chunks: embeddedChunks
    };
  }

  private async scheduledSlot<T>(
    phase: "interactive query" | "tokenization" | "model",
    priority: string,
    run: () => Promise<T>
  ): Promise<T> {
    this.logger.debug(`embedding scheduler waiting for ${phase} slot`, {
      event: event("embedding.scheduler.waiting"),
      priority,
      queue: this.scheduler.snapshot()
    });
    return this.scheduler.slot(priority, async () => {
      this.logger.debug(`embedding scheduler acquired ${phase} slot`, {
        event: event("embedding.scheduler.acquired"),
        priority,
        queue: this.scheduler.snapshot()
      });
      try {
        return await run();
      } finally {
        this.logger.debug(`embedding scheduler released ${phase} slot`, {
          event: event("embedding.scheduler.released"),
          priority,
          queue: this.scheduler.snapshot()
        });
      }
    });
  }

  private async embedGroup(group: ChunkCandidate[]): Promise<{
    vectors: number[][];
    measuredTokens: number | null;
  }> {
    const server = await this.requireEmbeddingServer();
    const texts = group.map((chunk) => chunk.text);
    const batchTokenLimit = this.embeddingBatchTokenLimit();
    if (
      group.length === 1 &&
      group[0] &&
      group[0].tokenCount > batchTokenLimit
    ) {
      this.logger.debug("embedding batch fell back to single long chunk", {
        event: event("embedding.batch.fallback_single"),
        embedding: {
          chunk_count: 1,
          token_count: group[0].tokenCount,
          n_batch: this.config.llamaNBatch,
          batch_token_limit: batchTokenLimit
        }
      });
    } else {
      this.logger.debug("embedding batch started", {
        event: event("embedding.batch.started"),
        embedding: {
          chunk_count: group.length,
          token_count: group.reduce((sum, chunk) => sum + chunk.tokenCount, 0),
          n_batch: this.config.llamaNBatch,
          batch_token_limit: batchTokenLimit
        }
      });
    }
    const result = await server.embed(texts);
    this.logger.debug("embedding batch completed", {
      event: event("embedding.batch.completed"),
      embedding: {
        chunk_count: group.length,
        measured_tokens: result.measuredTokens
      }
    });
    if (result.vectors.length !== group.length) {
      throw new Error("model returned an unexpected embedding count");
    }
    return result;
  }

  private async scheduledEmbeddings(
    chunks: ChunkCandidate[],
    priority: string
  ): Promise<{ vectors: number[][]; measuredTokens: number | null }> {
    const vectors: number[][] = [];
    let measuredTokenTotal = 0;
    let measuredTokenCount = 0;
    for (const group of this.embeddingGroups(chunks)) {
      const result = await this.scheduledSlot("model", priority, () =>
        this.embedGroup(group)
      );
      vectors.push(...result.vectors);
      if (result.measuredTokens !== null) {
        measuredTokenTotal += result.measuredTokens;
        measuredTokenCount += 1;
      }
    }
    return {
      vectors,
      measuredTokens: measuredTokenCount > 0 ? measuredTokenTotal : null
    };
  }

  private async loadEmbeddingModelOnce(): Promise<void> {
    if (this.embeddingServer !== null) {
      await this.embeddingServer.stop();
      this.embeddingServer = null;
    }
    if (this.shuttingDown) {
      throw new HttpError(503, "embedding service is shutting down");
    }
    this.logger.info("embedding model load started", {
      event: event("embedding.model.load_started"),
      model: {
        key: this.config.modelKey,
        repo: this.config.modelRepo,
        file: this.config.modelFile
      },
      runtime: {
        server: this.config.runtime.kind,
        n_ctx: this.config.llamaNCtx,
        n_batch: this.config.llamaNBatch,
        batch_token_headroom: this.config.llamaBatchTokenHeadroom,
        batch_token_limit: this.embeddingBatchTokenLimit(),
        n_ubatch: this.config.llamaNUbatch,
        n_threads: this.config.llamaNThreads
      }
    });
    try {
      const modelPath = this.resolveEmbeddingModelPath();
      this.embeddingServer = this.createClient({
        name: "embedding",
        modelPath,
        port: this.config.embeddingServerPort,
        pooling: "last",
        embedding: true,

        nCtx: this.config.llamaNCtx,
        nThreads: this.config.llamaNThreads,
        nBatch: this.config.llamaNBatch,
        nUbatch: this.config.llamaNUbatch,
        parallel: this.config.llamaParallel,
        promptCacheEnabled: false,
        accelerationPolicy: this.config.embeddingAccelerationPolicy,
        accelerationDevice: this.config.embeddingAccelerationDevice,
        gpuIdleUnloadSeconds: this.config.embeddingGpuIdleUnloadSeconds
      });
      await this.startClient(this.embeddingServer);
    } catch (error) {
      this.logger.error("embedding model load failed", {
        event: event("embedding.model.load_failed"),
        model: { key: this.config.modelKey },
        error: errorType(error)
      });
      this.embeddingServer = null;
      throw error;
    }
    this.logger.info("embedding model load completed", {
      event: event("embedding.model.load_completed"),
      model: {
        key: this.config.modelKey,
        dimensions: this.config.expectedDimensions
      },
      runtime: { server: this.config.runtime.kind }
    });
  }

  private resolveEmbeddingModelPath(): string {
    if (this.config.modelPath) {
      return this.config.modelPath;
    }
    return `/models/${this.config.modelFile}`;
  }

  private async startClient(client: LlamaEmbeddingClient): Promise<void> {
    const maybeStart = client as LlamaEmbeddingClient & {
      start?: () => Promise<void> | void;
    };
    await maybeStart.start?.();
  }
}
