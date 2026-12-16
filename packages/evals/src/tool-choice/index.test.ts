import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { toolChoiceMethodVersion } from "./benchmark.js";

const argv = process.argv;
const roots: string[] = [];
afterEach(async () => {
  process.argv = argv;
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

async function runCli(args: string[]) {
  vi.resetModules();
  process.argv = [process.execPath, "/tool-choice.js", ...args];
  await import("./index.js");
}

it("advertises explicit method identity in help and case inventory", async () => {
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await runCli(["--help"]);
  expect(String(output.mock.calls[0]![0])).toContain(
    `"methodVersion":"${toolChoiceMethodVersion}"`
  );
  await runCli(["--list-cases"]);
  expect(JSON.parse(String(output.mock.calls[1]![0])) as unknown).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ methodVersion: toolChoiceMethodVersion })
    ])
  );
});

it.each([undefined, "tool-choice-original", toolChoiceMethodVersion])(
  "scores CLI records only with explicit current method identity (%s)",
  async (methodVersion) => {
    const root = await mkdtemp(join(tmpdir(), "koed-tool-choice-cli-"));
    roots.push(root);
    const input = join(root, "runs.json");
    const output = join(root, "report.json");
    await writeFile(
      input,
      JSON.stringify([
        {
          caseId: "current-task-no-memory-needed",
          runIndex: 0,
          calls: [],
          finalResponse: "Done.",
          ...(methodVersion ? { methodVersion } : {})
        }
      ])
    );
    if (methodVersion !== toolChoiceMethodVersion) {
      await expect(runCli(["--score", input, "--out", output])).rejects.toThrow(
        "use the original benchmark method"
      );
      await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    await runCli(["--score", input, "--out", output]);
    expect(JSON.parse(await readFile(output, "utf8")) as unknown).toMatchObject(
      {
        methodVersion: toolChoiceMethodVersion,
        totalScore: 3,
        maxScore: 3,
        runs: [{ methodVersion: toolChoiceMethodVersion }]
      }
    );
  }
);
