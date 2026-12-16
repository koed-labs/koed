import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runExperienceReplayCli, runExperienceReplayCliMain } from "./index.js";
import { withFailurePreservingCleanup } from "./failure-diagnostics.js";

describe("Experience Replay CLI cancellation", () => {
  it("awaits cleanup before exiting a real SIGTERM-controlled CLI process", async () => {
    const entry = new URL(
      "../../dist/experience-replay/index.js",
      import.meta.url
    ).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import { runExperienceReplayCliMain } from ${JSON.stringify(entry)};
      const keepAlive = setInterval(() => {}, 1000);
      const code = await runExperienceReplayCliMain([], {
        run: async (_argv, { signal }) => {
          try {
            await new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              process.stdout.write("READY\\n");
            });
          } finally {
            await new Promise((resolve) => setTimeout(resolve, 50));
            process.stdout.write("CLEANUP_COMPLETE\\n");
          }
        },
        writeOutput: () => {},
        writeError: () => {}
      });
      clearInterval(keepAlive);
      process.exitCode = code;
    `
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let output = "";
    child.stderr.resume();
    const closed = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("READY\n")) resolve();
      });
      child.once("error", reject);
      child.once("close", () =>
        reject(new Error("CLI fixture exited before readiness"))
      );
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      await ready;
      child.kill("SIGTERM");
      await expect(closed).resolves.toEqual({ code: 143, signal: null });
      expect(output).toContain("CLEANUP_COMPLETE\n");
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await closed;
    }
  });

  it("honors cancellation before parsing commands or reading run inputs", async () => {
    const cancellation = new Error("Operator cancelled the run");
    const controller = new AbortController();
    controller.abort(cancellation);
    await expect(
      runExperienceReplayCli(["run", "--config", "/missing/config.json"], {
        signal: controller.signal
      })
    ).rejects.toBe(cancellation);
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "waits for asynchronous cleanup after %s and retains cleanup causes",
    async (signal) => {
      const signals = new EventEmitter();
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      let releaseCleanup!: () => void;
      const cleanupGate = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
      const cleanup = vi.fn(async () => {
        await cleanupGate;
        throw Object.assign(new Error("private cleanup text"), {
          code: "ECONNRESET"
        });
      });
      const writeError = vi.fn();
      const writeOutput = vi.fn();
      const run: typeof runExperienceReplayCli = async (_argv, options) =>
        withFailurePreservingCleanup(async () => {
          const cancellation = new Promise<never>((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(options.signal?.reason),
              { once: true }
            );
          });
          started();
          return cancellation;
        }, cleanup);
      let completed = false;
      const main = runExperienceReplayCliMain([], {
        run,
        signals,
        writeError,
        writeOutput
      }).then((exitCode) => {
        completed = true;
        return exitCode;
      });
      await ready;
      signals.emit(signal);
      await Promise.resolve();
      await Promise.resolve();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(completed).toBe(false);
      releaseCleanup();
      await expect(main).resolves.toBe(signal === "SIGINT" ? 130 : 143);
      expect(writeError).toHaveBeenCalledWith(
        expect.stringContaining("code=ECONNRESET")
      );
      expect(writeError.mock.calls.flat().join("")).not.toContain(
        "private cleanup text"
      );
      expect(writeOutput).not.toHaveBeenCalled();
      expect(signals.listenerCount(signal)).toBe(0);
    }
  );
});
