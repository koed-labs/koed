import { describe, expect, it } from "vitest";
import { selectTaskHardwareCohort } from "./hardware.js";

const task = (name: string, overrides = {}) => ({
  name,
  task_digest: `sha256:${name}`,
  resource_class: "cpu",
  agent_gpus: 0,
  verifier_gpus: 0,
  ...overrides
});

describe("hardware cohort selection", () => {
  it("defaults to CPU-only and excludes agent, verifier and resource GPU requirements", () => {
    const tasks = [
      task("cpu"),
      task("agent", { agent_gpus: 1 }),
      task("verifier", { verifier_gpus: 2 }),
      task("resource", { resource_class: "gpu" })
    ];
    const { selectedTasks, taskCohort } = selectTaskHardwareCohort(tasks);
    expect(selectedTasks.map((value) => value.name)).toEqual(["cpu"]);
    expect(taskCohort.universeTaskCount).toBe(4);
    expect(taskCohort.exclusions).toHaveLength(3);
    expect(Object.isFrozen(taskCohort.exclusions)).toBe(true);
    expect(selectTaskHardwareCohort(tasks, "all").selectedTasks).toHaveLength(
      4
    );
    expect(
      selectTaskHardwareCohort(tasks, "all").taskCohort.cohortHash
    ).not.toBe(taskCohort.cohortHash);
  });

  it("fails closed on unknown resources or missing published GPU declarations", () => {
    expect(() =>
      selectTaskHardwareCohort([task("unknown", { resource_class: "unknown" })])
    ).toThrow("Unknown resource");
    expect(() =>
      selectTaskHardwareCohort(
        [task("missing", { verifier_gpus: undefined })],
        "cpu-only",
        true
      )
    ).toThrow("declared GPU metadata");
    expect(() =>
      selectTaskHardwareCohort(
        [task("invalid", { agent_gpus: -1 })],
        "all",
        true
      )
    ).toThrow("declared GPU metadata");
  });
});
