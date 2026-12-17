import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createExactEmbeddingTokenizer,
  createRecordedExactEmbeddingTokenizer,
  type ExactEmbeddingTokenizerOptions
} from "./exact-embedding-tokenizer.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true }))
  );
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const fixture = async (body = 'process.stdout.write("[14990,1879]\\n");') => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "koed-exact-tokenizer-"));
  directories.push(dir);
  const binary = path.join(dir, "tokenize");
  const modelPath = path.join(dir, "model.gguf");
  const program = `#!${process.execPath}\nconst fs=require("node:fs"); let input=""; process.stdin.setEncoding("utf8");process.stdin.on("data",part=>input+=part);process.stdin.on("end",()=>{${body}});\n`;
  await writeFile(binary, program, { mode: 0o700 });
  await writeFile(modelPath, "pinned-model");
  return {
    dir,
    options: {
      binary,
      binarySha256: sha(program),
      modelPath,
      modelArtifactSha256: sha("pinned-model")
    } satisfies ExactEmbeddingTokenizerOptions
  };
};

describe("pinned asynchronous embedding tokenizer", () => {
  it("uses the persistent controlled process while retaining exact parsing and cache", async () => {
    const { options } = await fixture();
    const close = vi.fn(async () => ({
      containerName: "tokenizer",
      containerId: "b".repeat(64),
      imageId: `sha256:${"a".repeat(64)}`,
      nativeExecutable: "/usr/local/bin/llama-tokenize",
      exitCode: 0,
      cleanupConfirmed: true as const
    }));
    const execute = vi.fn(
      (request: {
        executable: string;
        args: readonly string[];
        cwd: string;
        env: NodeJS.ProcessEnv;
      }) => {
        const child = spawn(options.binary, [...request.args], {
          env: request.env,
          stdio: ["pipe", "pipe", "pipe"]
        });
        const terminal = new Promise<{ exitCode: number | null }>((resolve) =>
          child.once("close", (exitCode) => resolve({ exitCode }))
        );
        return {
          child,
          terminal,
          close: async () => {
            child.kill("SIGTERM");
            await terminal;
          }
        };
      }
    );
    const counter = createExactEmbeddingTokenizer({
      ...options,
      containerExecution: {
        process: { spawn: execute, close },
        executable: "/usr/local/bin/llama-tokenize",
        modelPath: "/models/embedding.gguf",
        cwd: "/work"
      }
    });
    expect(await counter.count("private sample")).toBe(2);
    expect(await counter.count("private sample")).toBe(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toEqual({
      executable: "/usr/local/bin/llama-tokenize",
      cwd: "/work",
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
      args: [
        "--model",
        "/models/embedding.gguf",
        "--stdin",
        "--no-bos",
        "--no-escape",
        "--ids",
        "--log-disable"
      ]
    });
    expect(counter.telemetry()).toMatchObject({
      processCount: 1,
      cacheHits: 1
    });
    await counter.close?.();
    expect(close).toHaveBeenCalledTimes(1);
  });
  it("uses the frozen configuration binary pin and refuses an environment override", async () => {
    const { options } = await fixture();
    const environment = {
      KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY: options.binary,
      KOED_EXPERIENCE_REPLAY_TOKENIZER_MODEL_PATH: options.modelPath
    };
    expect(() =>
      createRecordedExactEmbeddingTokenizer(
        { artifact_sha256: options.modelArtifactSha256 },
        environment
      )
    ).toThrow("CONFIG_BINARY_PIN_REQUIRED");
    const embedding = {
      artifact_sha256: options.modelArtifactSha256,
      tokenizer_binary_sha256: options.binarySha256
    };
    expect(() =>
      createRecordedExactEmbeddingTokenizer(embedding, {
        ...environment,
        KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY_SHA256: "0".repeat(64)
      })
    ).toThrow("ENV_BINARY_PIN_MISMATCH");
    const counter = createRecordedExactEmbeddingTokenizer(
      embedding,
      environment
    );
    await counter.verifyAssets();
    expect(counter.telemetry().processCount).toBe(0);
    expect(await counter.count("input")).toBe(2);
  });
  it("uses exact native IDs with stdin, fixed flags and no inherited credentials", async () => {
    const { options } = await fixture(`
      const expected=["--model",${JSON.stringify("MODEL")},"--stdin","--no-bos","--no-escape","--ids","--log-disable"];
      expected[1]=process.argv[3];
      if(JSON.stringify(process.argv.slice(2))!==JSON.stringify(expected)) process.exit(5);
      if(Object.keys(process.env).some(k=>!["PATH","LANG","LC_ALL"].includes(k))) process.exit(6);
      if(input!=="你好\\n\\\\n<|im_start|>") process.exit(7);
      process.stdout.write("[108386,198,1699,151644]");
    `);
    const counter = createExactEmbeddingTokenizer(options);
    expect(await counter.count("你好\n\\n<|im_start|>")).toBe(4);
    expect(counter.identity).toMatchObject({
      binarySha256: options.binarySha256,
      modelArtifactSha256: options.modelArtifactSha256,
      addSpecial: false,
      parseSpecial: true
    });
    expect(counter.telemetry().processCount).toBe(1);
    expect(counter.telemetry().processElapsedMs).toBeGreaterThan(0);
  });

  it("retains observed zero tokens for empty input", async () => {
    const { options } = await fixture('process.stdout.write("[]");');
    expect(await createExactEmbeddingTokenizer(options).count("")).toBe(0);
  });

  it("requires binary execute access on initial and subsequent asset checks", async () => {
    const { options } = await fixture();
    const counter = createExactEmbeddingTokenizer(options);
    await counter.verifyAssets();
    await chmod(options.binary, 0o600);
    await expect(counter.verifyAssets()).rejects.toThrow(
      /^EXACT_TOKENIZER_BINARY_NOT_EXECUTABLE$/
    );
    const unpreparedCounter = createExactEmbeddingTokenizer(options);
    await expect(unpreparedCounter.count("private input")).rejects.toThrow(
      /^EXACT_TOKENIZER_BINARY_NOT_EXECUTABLE$/
    );
    expect(counter.telemetry().processCount).toBe(0);
    expect(unpreparedCounter.telemetry().processCount).toBe(0);
  });

  it("rejects malformed UTF-16 instead of silently replacing its bytes", async () => {
    const { options } = await fixture();
    const counter = createExactEmbeddingTokenizer(options);
    await expect(counter.count("\ud800")).rejects.toThrow("INVALID_TEXT");
    expect(counter.telemetry().processCount).toBe(0);
  });

  it.each(["binarySha256", "modelArtifactSha256"] as const)(
    "rejects mismatched %s before process launch",
    async (field) => {
      const { options } = await fixture();
      const counter = createExactEmbeddingTokenizer({
        ...options,
        [field]: "0".repeat(64)
      });
      await expect(counter.count("private input")).rejects.toThrow(
        "ASSET_DIGEST_MISMATCH"
      );
      expect(counter.telemetry().processCount).toBe(0);
    }
  );

  it("rejects changed assets even on cache hits", async () => {
    const { options } = await fixture();
    const counter = createExactEmbeddingTokenizer(options);
    expect(await counter.count("repeated")).toBe(2);
    await writeFile(options.modelPath, "changed-model");
    await expect(counter.count("repeated")).rejects.toThrow("ASSET_CHANGED");
    expect(counter.telemetry().cacheHits).toBe(0);
  });

  it("rejects symlinked assets", async () => {
    const { dir, options } = await fixture();
    const link = path.join(dir, "alias.gguf");
    await symlink(options.modelPath, link);
    await expect(
      createExactEmbeddingTokenizer({ ...options, modelPath: link }).count(
        "input"
      )
    ).rejects.toThrow("UNSAFE_ASSET");
  });

  it.each([
    "{}",
    "[1,-2]",
    "[1,1.5]",
    '["secret"]',
    "[1]\nTotal number of tokens: 1",
    "garbage"
  ])(
    "rejects malformed native output %s without echoing output or input",
    async (output) => {
      const { options } = await fixture(
        `process.stdout.write(${JSON.stringify(output)});`
      );
      await expect(
        createExactEmbeddingTokenizer(options).count("sk-private-input")
      ).rejects.toThrow(/^EXACT_TOKENIZER_INVALID_OUTPUT$/);
    }
  );

  it("enforces bounded output and timeout", async () => {
    const huge = await fixture('process.stdout.write("x".repeat(8192));');
    await expect(
      createExactEmbeddingTokenizer({
        ...huge.options,
        maxOutputBytes: 32
      }).count("input")
    ).rejects.toThrow("OUTPUT_LIMIT");
    const slow = await fixture(
      'setTimeout(()=>process.stdout.write("[1]"),5000);'
    );
    await expect(
      createExactEmbeddingTokenizer({ ...slow.options, timeoutMs: 50 }).count(
        "input"
      )
    ).rejects.toThrow("TIMEOUT");
  });

  it("kills and awaits an aborted native process without blocking the event loop", async () => {
    const { dir, options } = await fixture(
      'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);fs.writeFileSync(__filename+".pid.tmp",String(process.pid));fs.renameSync(__filename+".pid.tmp",__filename+".pid");'
    );
    const pidFile = options.binary + ".pid";
    const controller = new AbortController();
    const ready = new Promise<void>((resolve) => {
      const watcher = watch(dir, (_, name) => {
        if (name === "tokenize.pid") {
          watcher.close();
          resolve();
        }
      });
    });
    const promise = createExactEmbeddingTokenizer(options).count(
      "private",
      controller.signal
    );
    const rejection = expect(promise).rejects.toThrow("ABORTED");
    await ready;
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    controller.abort();
    await rejection;
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("caches by exact content with entry and byte LRU bounds", async () => {
    const { options } = await fixture();
    const counter = createExactEmbeddingTokenizer({
      ...options,
      maxCacheEntries: 2,
      maxCacheBytes: 4
    });
    await counter.count("aa");
    await counter.count("bb");
    await counter.count("aa");
    expect(counter.telemetry()).toMatchObject({
      processCount: 2,
      cacheHits: 1
    });
    await counter.count("cc");
    await counter.count("bb");
    expect(counter.telemetry().processCount).toBe(4);
    await counter.count("too-large-for-cache");
    await counter.count("too-large-for-cache");
    expect(counter.telemetry().processCount).toBe(6);
  });
});
