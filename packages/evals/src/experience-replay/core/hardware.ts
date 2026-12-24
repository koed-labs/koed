import type { TaskHardwarePolicy } from "./config.js";
import { deepFreeze, immutableHash } from "./hash.js";

export interface HardwareTask {
  name: string;
  task_digest: string;
  resource_class: string;
  agent_gpus?: number;
  verifier_gpus?: number;
}

export interface TaskHardwareCohort {
  version: 1;
  policy: TaskHardwarePolicy;
  universeTaskCount: number;
  selectedTaskCount: number;
  universeTaskDigests: readonly string[];
  selectedTaskDigests: readonly string[];
  exclusions: readonly {
    taskName: string;
    taskDigest: string;
    reason: "gpu_required";
  }[];
  cohortHash: string;
}

/** Published Hub tasks must attest both agent and verifier GPU requirements. */
export const selectTaskHardwareCohort = <T extends HardwareTask>(
  tasks: readonly T[],
  policy: TaskHardwarePolicy = "cpu-only",
  published = false
): {
  selectedTasks: readonly T[];
  taskCohort: Readonly<TaskHardwareCohort>;
} => {
  const exclusions: TaskHardwareCohort["exclusions"][number][] = [];
  const selectedTasks = tasks.filter((task) => {
    if (!["cpu", "gpu"].includes(task.resource_class))
      throw new Error(
        `Unknown resource metadata for ${task.name}; refresh the pinned corpus manifest`
      );
    for (const value of [task.agent_gpus, task.verifier_gpus]) {
      if (
        (published || value !== undefined) &&
        (!Number.isSafeInteger(value) || value! < 0)
      )
        throw new Error(
          `Missing or invalid declared GPU metadata for ${task.name}; regenerate the pinned Hub corpus manifest`
        );
    }
    const gpu =
      task.resource_class === "gpu" ||
      (task.agent_gpus ?? 0) > 0 ||
      (task.verifier_gpus ?? 0) > 0;
    if (policy === "cpu-only" && gpu) {
      exclusions.push({
        taskName: task.name,
        taskDigest: task.task_digest,
        reason: "gpu_required"
      });
      return false;
    }
    return true;
  });
  const body = {
    version: 1 as const,
    policy,
    universeTaskCount: tasks.length,
    selectedTaskCount: selectedTasks.length,
    universeTaskDigests: tasks.map((task) => task.task_digest),
    selectedTaskDigests: selectedTasks.map((task) => task.task_digest),
    exclusions
  };
  return {
    selectedTasks,
    taskCohort: deepFreeze({ ...body, cohortHash: immutableHash(body) })
  };
};
