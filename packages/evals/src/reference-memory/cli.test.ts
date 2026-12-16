import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { referenceConfigSchema } from "./config.js";
import {
  runReferenceCli,
  validateReferenceRows,
  type ReferenceCliDependencies
} from "./cli.js";
import type { ReferenceDataset } from "./types.js";
import { presentBenchmarkMemoryAnswer } from "../benchmark/memory-answer-presentation.js";
import { BeamMemoryAnswerFallbackError } from "../beam/product.js";

const directories: string[] = [];
interface TestReport {
  rows: { status: string; grade: { value: number | null } }[];
  summary: {
    completed: number;
    byArm: Record<string, { mean: number | null }>;
  };
}
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const output = await mkdtemp(path.join(os.tmpdir(), "reference-cli-"));
  directories.push(output);
  const profile = { model: "gpt-6-luna", reasoning: "high" };
  const config = referenceConfigSchema.parse({
    schema_version: 1,
    benchmark: "longmemeval",
    dataset_directory: "/private/data",
    output_directory: output,
    runtime_manifest: "/private/runtime",
    service_profile: "/private/services",
    auth_descriptor: "/private/auth",
    auth_grant: "test",
    reader: profile,
    helper: profile,
    lcm: profile,
    judge: profile,
    arms: ["full-history", "no-history"],
    tokenizer: {
      python: "/test/python",
      cache_directory: "/test/cache",
      encoding: "o200k_base"
    }
  });
  const dataset: ReferenceDataset = {
    suite: "longmemeval",
    setup: {},
    histories: ["h1", "h2"].map((id) => ({
      id,
      sourceSessions: {
        benchmarkId: "test",
        transformation: "test",
        sessions: [{ id, messages: [{ id: "m", role: "user", content: id }] }]
      },
      fullContext: id
    })),
    questions: ["h1", "h2"].map((historyId, index) => ({
      id: `q${index}`,
      historyId,
      question: "question"
    })),
    readerPrompt: (_q, context) => `reader:${context}`,
    grade: async (_q, _a, judge) => {
      await judge("judge");
      return { metric: "accuracy", status: "completed", value: 1 };
    }
  };
  const native = vi.fn(async () => ({ text: "answer", model: "gpt-6-luna" }));
  const close = vi.fn(async () => ({}));
  const containers = vi.fn(async () => ({
    backend: { isolation: "test" },
    services: { hostEnvironment: {} },
    close
  }));
  const outputText: string[] = [];
  const resolve = async () => ({
    config,
    dataset,
    runtime: { binaries: { codex: { path: "/test/codex" } } },
    services: { embedding: { model_artifact_sha256: "artifact" } },
    setup: { fixture: true }
  });
  const deps = {
    resolve,
    provenance: async () => ({ fixture: "source" }),
    containers,
    native,
    backend: async (_backend: unknown, task: () => Promise<unknown>) => task(),
    tokenize: async () => ({ texts: [{ tokens: 10 }] }),
    output: (text: string) => outputText.push(text)
  } as unknown as Partial<ReferenceCliDependencies>;
  const runDirectory = async () =>
    path.join(output, (await readdir(output))[0]!);
  return {
    config,
    dataset,
    native,
    containers,
    close,
    deps,
    outputText,
    runDirectory
  };
}
describe("reference runner", () => {
  it("records asynchronous Memory Answer fallback diagnostics as reader context", async () => {
    const f = await fixture();
    f.config.arms = ["koed"];
    const diagnostics = {
      markdown: "fallback evidence",
      retrieval: { evidenceCount: 0 },
      localMemoryWorker: {
        provider: "codex" as const,
        promptVersion: "fixture",
        jobId: "fixture",
        model: "fixture",
        usedFallback: true
      }
    };
    const product = async () => ({
      databaseUrl: "fixture",
      state: { fixture: true },
      preparation: {},
      answer: async () => {
        await Promise.resolve();
        throw new BeamMemoryAnswerFallbackError(diagnostics);
      },
      close: async () => {}
    });
    expect(
      await runReferenceCli("longmemeval", ["--config", "private"], {
        ...f.deps,
        product: product as unknown as ReferenceCliDependencies["product"],
        containers: (async () => ({
          backend: { isolation: "test" },
          services: { hostEnvironment: {} },
          close: f.close,
          dumpDatabase: async (_url: string, file: string) =>
            writeFile(file, "fixture")
        })) as unknown as ReferenceCliDependencies["containers"]
      })
    ).toBe(0);
    expect(f.native).toHaveBeenCalledWith(
      expect.stringContaining("fallback evidence"),
      expect.any(Object),
      expect.any(Number)
    );
    const report = JSON.parse(
      await readFile(
        path.join(await f.runDirectory(), "native-report.json"),
        "utf8"
      )
    ) as { rows: { memory: { diagnostics: unknown } }[] };
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]?.memory.diagnostics).toEqual(diagnostics);
  });
  it("creates a missing results parent before starting a fresh run", async () => {
    const f = await fixture();
    f.config.output_directory = path.join(
      f.config.output_directory,
      "new",
      "results"
    );
    expect(
      await runReferenceCli("longmemeval", ["--config", "private"], f.deps)
    ).toBe(0);
    const runs = await readdir(f.config.output_directory);
    expect(runs).toHaveLength(1);
    const report = JSON.parse(
      await readFile(
        path.join(f.config.output_directory, runs[0]!, "native-report.json"),
        "utf8"
      )
    ) as TestReport;
    expect(report.summary.completed).toBe(4);
  });

  it.each(["longmemeval", "memoryagentbench"] as const)(
    "isolates %s histories and preserves all arm contexts and raw captures",
    async (suite) => {
      const f = await fixture();
      f.config.benchmark = suite;
      f.dataset.suite = suite;
      f.config.arms = ["koed", "full-history", "no-history"];
      const lifecycle: string[] = [];
      const containers = async () => ({
        backend: { isolation: "test" },
        services: { hostEnvironment: {} },
        close: f.close,
        dumpDatabase: async (database: string, file: string) => {
          lifecycle.push(`dump:${database}`);
          await writeFile(file, database);
        }
      });
      const product: ReferenceCliDependencies["product"] = (async (
        options: Parameters<ReferenceCliDependencies["product"]>[0]
      ) => {
        const historyId = options.sourceSessions.sessions[0]!.id;
        lifecycle.push(`prepare:${historyId}`);
        expect(options.environment.MEMORY_ANSWER_MAX_ATTEMPTS).toBe("2");
        expect(options.environment.MEMORY_LCM_SUMMARY_MAX_ATTEMPTS).toBe("2");
        return {
          databaseUrl: historyId,
          state: { fixture: historyId },
          preparation: { fixture: true },
          answer: async () =>
            presentBenchmarkMemoryAnswer({
              markdown: `memory:${historyId}`,
              retrieval: { evidenceCount: 0 },
              localMemoryWorker: {
                provider: "codex",
                promptVersion: "fixture",
                jobId: "fixture",
                model: "fixture",
                usedFallback: false
              }
            }),
          close: async () => {
            expect(
              await readFile(
                path.join(options.directory, "prepared-state.private.json"),
                "utf8"
              )
            ).toContain(historyId);
            lifecycle.push(`close:${historyId}`);
          }
        };
      }) as unknown as ReferenceCliDependencies["product"];
      expect(
        await runReferenceCli(suite, ["--config", "private"], {
          ...f.deps,
          product,
          containers:
            containers as unknown as ReferenceCliDependencies["containers"]
        })
      ).toBe(0);
      expect(lifecycle).toEqual([
        "prepare:h1",
        "dump:h1",
        "close:h1",
        "prepare:h2",
        "dump:h2",
        "close:h2"
      ]);
      const report = JSON.parse(
        await readFile(
          path.join(await f.runDirectory(), "native-report.json"),
          "utf8"
        )
      ) as {
        setup: { memoryAnswerPresentation: { methodVersion: string } };
        rows: {
          arm: string;
          readerContext: string;
          memory?: { rawMarkdown: string; diagnostics: { markdown: string } };
        }[];
      };
      expect(report.setup.memoryAnswerPresentation.methodVersion).toBe(
        "one-shot-public-mcp-answer-only-v2"
      );
      const koed = report.rows.filter((row) => row.arm === "koed");
      expect(koed).toHaveLength(2);
      for (const [index, id] of ["h1", "h2"].entries()) {
        expect(koed[index]!.readerContext).toContain(
          `<koed-memory-answer>\nmemory:${id}\n</koed-memory-answer>`
        );
        expect(koed[index]!.memory?.rawMarkdown).toBe(`memory:${id}`);
        expect(koed[index]!.memory?.diagnostics.markdown).toBe(`memory:${id}`);
      }
      expect(
        report.rows
          .filter((row) => row.arm === "full-history")
          .map((row) => row.readerContext)
      ).toEqual(["h1", "h2"]);
      expect(
        report.rows
          .filter((row) => row.arm === "no-history")
          .map((row) => row.readerContext)
      ).toEqual(["", ""]);
    }
  );
  it("continues baselines when a history cannot be prepared", async () => {
    const f = await fixture();
    f.config.arms = ["koed", "no-history"];
    const product = vi.fn(async () => {
      throw new Error("preparation unavailable");
    });
    expect(
      await runReferenceCli("longmemeval", ["--config", "private"], {
        ...f.deps,
        product: product as unknown as ReferenceCliDependencies["product"]
      })
    ).toBe(1);
    const report = JSON.parse(
      await readFile(
        path.join(await f.runDirectory(), "native-report.json"),
        "utf8"
      )
    ) as TestReport;
    expect(
      report.rows.filter((row) => row.status === "completed")
    ).toHaveLength(2);
    expect(product).toHaveBeenCalledTimes(2);
    expect(f.native).toHaveBeenCalledTimes(4);
  });
  it("does not truncate or submit an oversized full-history prompt", async () => {
    const f = await fixture();
    f.config.max_prompt_tokens = 5;
    expect(
      await runReferenceCli("longmemeval", ["--config", "private"], f.deps)
    ).toBe(1);
    expect(f.native).toHaveBeenCalledTimes(4);
    const report = JSON.parse(
      await readFile(
        path.join(await f.runDirectory(), "native-report.json"),
        "utf8"
      )
    ) as TestReport;
    expect(report.rows.filter((row) => row.status === "pending")).toHaveLength(
      2
    );
  });
  it("plans without starting services, tokenizers or native calls", async () => {
    const f = await fixture();
    expect(
      await runReferenceCli(
        "longmemeval",
        ["--config", "private", "--plan"],
        f.deps
      )
    ).toBe(0);
    expect(f.containers).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
    expect(
      (JSON.parse(f.outputText[0]!) as { expected: number }).expected
    ).toBe(4);
  });
  it("checkpoints all independent histories and makes completed resume a no-op", async () => {
    const f = await fixture();
    expect(
      await runReferenceCli("longmemeval", ["--config", "private"], f.deps)
    ).toBe(0);
    const directory = await f.runDirectory();
    const report = JSON.parse(
      await readFile(path.join(directory, "native-report.json"), "utf8")
    ) as TestReport;
    expect(report.rows).toHaveLength(4);
    expect(report.summary.completed).toBe(4);
    expect(f.native).toHaveBeenCalledTimes(8);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(
      await runReferenceCli(
        "longmemeval",
        ["--config", "private", "--resume", directory],
        f.deps
      )
    ).toBe(0);
    expect(f.native).toHaveBeenCalledTimes(8);
    expect(f.containers).toHaveBeenCalledTimes(1);
  });
  it("continues other outcomes after a native failure without retrying the failed cell", async () => {
    const f = await fixture();
    f.native.mockRejectedValueOnce(new Error("network unavailable") as never);
    expect(
      await runReferenceCli("longmemeval", ["--config", "private"], f.deps)
    ).toBe(1);
    const directory = await f.runDirectory();
    const report = JSON.parse(
      await readFile(path.join(directory, "native-report.json"), "utf8")
    ) as TestReport;
    expect(
      report.rows.filter((row: { status: string }) => row.status === "pending")
    ).toHaveLength(1);
    expect(report.summary.completed).toBe(3);
    expect(f.native).toHaveBeenCalledTimes(7);
    expect(
      await runReferenceCli(
        "longmemeval",
        ["--config", "private", "--resume", directory],
        f.deps
      )
    ).toBe(1);
    expect(f.native).toHaveBeenCalledTimes(7);
  });
  it("retains an unavailable grade and continues other questions", async () => {
    const f = await fixture();
    f.dataset.grade = async () => {
      throw new Error("judge unavailable");
    };
    expect(
      await runReferenceCli("longmemeval", ["--config", "private"], f.deps)
    ).toBe(0);
    const report = JSON.parse(
      await readFile(
        path.join(await f.runDirectory(), "native-report.json"),
        "utf8"
      )
    ) as TestReport;
    expect(
      report.rows.every(
        (row: { grade: { value: unknown } }) => row.grade.value === null
      )
    ).toBe(true);
    expect(report.summary.byArm["full-history"]!.mean).toBeNull();
  });
  it("fails closed on source drift before resuming", async () => {
    const f = await fixture();
    await runReferenceCli("longmemeval", ["--config", "private"], f.deps);
    await expect(
      runReferenceCli(
        "longmemeval",
        ["--config", "private", "--resume", await f.runDirectory()],
        {
          ...f.deps,
          provenance: (async () => ({
            changed: true
          })) as unknown as ReferenceCliDependencies["provenance"]
        }
      )
    ).rejects.toThrow("unchanged source");
  });
  it("rejects invalid resume row coverage", () => {
    expect(() =>
      validateReferenceRows(
        {
          schemaVersion: "koed-reference-memory-report-v1",
          setupHash: "hash",
          rows: [
            { id: "q", status: "completed" },
            { id: "q", status: "completed" }
          ]
        },
        "hash",
        ["q"]
      )
    ).toThrow("duplicate");
  });
});
