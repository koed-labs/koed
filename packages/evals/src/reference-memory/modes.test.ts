import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runLongMemEvalCli } from "./modes.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function config(value: unknown) {
  const root = await mkdtemp(join(tmpdir(), "koed-lme-modes-"));
  roots.push(root);
  const file = join(root, "config.json");
  await writeFile(file, JSON.stringify(value));
  return file;
}
const dependencies = () => ({
  qa: vi.fn(async () => 0),
  retrieval: vi.fn(async () => 0),
  output: vi.fn()
});
describe("LongMemEval evaluation modes", () => {
  it.each([undefined, "qa", "retrieval"])(
    "dispatches configuration mode %s before running a method",
    async (evaluation_mode) => {
      const file = await config({ evaluation_mode });
      const deps = dependencies();
      await runLongMemEvalCli(["--config", file, "--plan"], deps);
      expect(
        deps[evaluation_mode === "retrieval" ? "retrieval" : "qa"]
      ).toHaveBeenCalledWith(["--config", file, "--plan"]);
    }
  );
  it("accepts an explicit CLI mode and forwards resume unchanged", async () => {
    const file = await config({});
    const deps = dependencies();
    await runLongMemEvalCli(
      ["--mode", "retrieval", "--config", file, "--resume", "/private/run"],
      deps
    );
    expect(deps.retrieval).toHaveBeenCalledWith([
      "--config",
      file,
      "--resume",
      "/private/run"
    ]);
  });
  it("rejects conflicting modes rather than changing a frozen method", async () => {
    const file = await config({ evaluation_mode: "qa" });
    await expect(
      runLongMemEvalCli(
        ["--config", file, "--mode", "retrieval"],
        dependencies()
      )
    ).rejects.toThrow("conflicts");
  });
  it("lists both modes without loading configurations or running them", async () => {
    const deps = dependencies();
    await runLongMemEvalCli(["--help"], deps);
    expect(deps.output).toHaveBeenCalledWith(
      expect.stringContaining("qa|retrieval")
    );
    expect(deps.qa).not.toHaveBeenCalled();
    expect(deps.retrieval).not.toHaveBeenCalled();
  });
});
