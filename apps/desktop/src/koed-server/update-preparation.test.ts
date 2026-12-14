import { EventEmitter, once } from "node:events";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  requireExclusiveMacExecutable,
  stopOwnedSupervisorForUpdate
} from "./update-preparation.js";

describe("macOS update process evidence", () => {
  const inspect = (stdout: string, stderr = "", supervisorPid?: number) =>
    requireExclusiveMacExecutable(
      "/Applications/Test Koed.app/Contents/MacOS/Koed",
      123,
      async () => ({ stdout, stderr }),
      supervisorPid
    );

  it("requires a positive reference to the installed executable by the main process", async () => {
    await expect(inspect("p123\nR1\nftxt\n")).resolves.toBeUndefined();
  });

  it("blocks another CLI home using the same binary without signalling it", async () => {
    await expect(inspect("p456\nR123\nftxt\np123\nR1\nftxt\n")).rejects.toThrow(
      /other Koed homes/
    );
  });

  it("allows only direct children of a present supervisor before stop", async () => {
    const main = "p123\nR1\nftxt\n";
    const child = "p789\nR456\nftxt\n";
    const tree = main + child + "p456\nR1\nftxt\n";
    await expect(inspect(tree, "", 456)).resolves.toBeUndefined();
    await expect(inspect(main, "", 123)).rejects.toThrow(/could not verify/);
    await expect(inspect(tree + child, "", 456)).rejects.toThrow(
      /could not verify/
    );
    await expect(inspect(main + child, "", 456)).rejects.toThrow(
      /could not verify/
    );
    await expect(inspect(tree + "p888\nR789\nftxt\n", "", 456)).rejects.toThrow(
      /other Koed homes/
    );
    await expect(inspect(tree)).rejects.toThrow(/other Koed homes/);
  });

  it.skipIf(process.platform !== "darwin")(
    "inspects real macOS executable references across independent synthetic homes",
    async () => {
      const temp = mkdtempSync(join(tmpdir(), "koed-update-probe-"));
      const executable = join(temp, "synthetic service");
      const children: ChildProcess[] = [];
      try {
        // A relocated copy of an Apple platform binary can emit "spawn" and
        // then be killed by macOS before executing its first instruction.
        // Compile an independent executable and require a byte from main().
        execFileSync("/usr/bin/clang", ["-x", "c", "-", "-o", executable], {
          input: `#include <unistd.h>
#include <sys/wait.h>
int main(int argc, char **argv) {
  char byte;
  if (argc > 1) {
    for (int i = 0; i < 2; i++) {
      pid_t pid = fork();
      if (pid < 0) return 1;
      if (!pid) _exit(read(0, &byte, 1) < 0);
    }
  }
  if (write(1, "R", 1) != 1) return 1;
  if (read(0, &byte, 1) < 0) return 1;
  while (wait(NULL) > 0) {}
  return 0;
}
`,
          timeout: 10_000
        });
        const start = async (home: string, args: string[] = []) => {
          const child = spawn(executable, args, {
            env: { KOED_HOME: home }
          });
          children.push(child);
          const ready = await Promise.race([
            once(child.stdout, "data").then(([chunk]) => String(chunk)),
            once(child, "exit").then(() => "exited before ready")
          ]);
          expect(ready).toBe("R");
          return child.pid!;
        };
        const ownPid = await start(join(temp, "one"));
        await expect(
          requireExclusiveMacExecutable(executable, ownPid)
        ).resolves.toBeUndefined();
        const supervisor = await start(join(temp, "one"), ["supervisor"]);
        const preflight = () =>
          requireExclusiveMacExecutable(
            executable,
            ownPid,
            undefined,
            supervisor
          );
        await expect(preflight()).resolves.toBeUndefined();
        await start(join(temp, "two"));
        await expect(preflight()).rejects.toThrow(/other Koed homes/);
        expect(
          children.every((child) => child.exitCode === null && !child.killed)
        ).toBe(true);
      } finally {
        await Promise.all(
          children
            .filter(
              (child) =>
                child.pid &&
                child.exitCode === null &&
                child.signalCode === null
            )
            .map(async (child) => {
              const closed = once(child, "exit");
              child.stdin?.end();
              await closed;
            })
        );
        rmSync(temp, { recursive: true, force: true });
      }
    },
    25_000
  );

  it.each([
    ["", ""],
    ["p456\nR1\nftxt\n", ""],
    ["p123\nR1\n", ""],
    ["p123\nftxt\n", ""],
    ["p123\nR1\nftxt\n", "incomplete inventory /private/user/path"],
    ["p123\nR1\nftxt\nmalformed\n", ""]
  ])(
    "rejects missing, partial and malformed evidence without exposing system output",
    async (stdout, stderr) => {
      await expect(inspect(stdout, stderr)).rejects.toThrow(
        /^Koed could not verify/
      );
    }
  );

  it("times out without escalating to a signal or treating an IPC send as stopped evidence", async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        connected: true,
        killed: false,
        send: vi.fn(),
        kill: vi.fn()
      });
      const stopped = expect(
        stopOwnedSupervisorForUpdate(child as unknown as ChildProcess, 500)
      ).rejects.toThrow(/did not shut down cleanly/);
      await vi.advanceTimersByTimeAsync(500);
      await stopped;
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.listenerCount("exit")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
