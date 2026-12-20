import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMlxBundle, mlxManifest } from "./mlx-model-bundle.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "koed-mlx-download-"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

it.each(["stall", "cancel"])(
  "bounds the initial MLX response and cleans up on %s",
  async (mode) => {
    const started = deferred<AbortSignal>();
    const controller = new AbortController();
    const result = installMlxBundle(mlxManifest(dir), {
      signal: controller.signal,
      fetch: (_, init) =>
        new Promise<Response>((_, reject) => {
          const signal = init!.signal!;
          started.resolve(signal);
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true
          });
        })
    });
    const signal = await started.promise;
    const check = expect(result).rejects.toThrow(
      mode === "stall" ? "download stalled" : "cancelled"
    );
    if (mode === "stall") await vi.advanceTimersByTimeAsync(30_001);
    else controller.abort();
    await check;
    expect(signal.aborted).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  }
);

it("resets the MLX inactivity timeout with each chunk and discards a stalled generation", async () => {
  const first = deferred<void>();
  const second = deferred<void>();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const result = installMlxBundle(mlxManifest(dir), {
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller;
            body.enqueue(new Uint8Array([1]));
          }
        })
      ),
    onProgress({ completedBytes }) {
      if (completedBytes === 1) first.resolve();
      if (completedBytes === 2) second.resolve();
    }
  });
  const check = expect(result).rejects.toThrow("download stalled");
  await first.promise;
  await vi.advanceTimersByTimeAsync(20_000);
  body.enqueue(new Uint8Array([2]));
  await second.promise;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(readdirSync(dir)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(10_001);
  await check;
  expect(readdirSync(dir)).toEqual([]);
});
