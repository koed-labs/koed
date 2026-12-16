const SHA256 = /^sha256:[a-f0-9]{64}$/u;

export interface TaskInstructionAdaptation {
  policy:
    | "koed-memory-eval-task-instruction-v2"
    | "koed-memory-eval-task-instruction-v3"
    | "koed-memory-eval-task-instruction-v4";
  original_sha256: string;
  adapted_sha256: string;
  agent_guidance_sha256: string | null;
  task_agent_guidance_sha256?: string | null;
  injected_agent_guidance_sha256?: string | null;
  guidance_policy?:
    | "koed-mcp-exposed-v1"
    | "koed-native-instructions-v1"
    | "task-only-v1";
  native_instruction_channel?:
    | "codex-developer-instructions"
    | "claude-append-system-prompt";
  native_instruction_sha256?: string | null;
  native_instruction_delivery?: "observed";
}

export function parseTaskInstructionAdaptation(
  value: unknown
): TaskInstructionAdaptation {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid task instruction adaptation");
  const record = value as Record<string, unknown>;
  const native = record.policy === "koed-memory-eval-task-instruction-v4";
  const current =
    native || record.policy === "koed-memory-eval-task-instruction-v3";
  if (!current && record.policy !== "koed-memory-eval-task-instruction-v2")
    throw new Error("Harbor task instruction adaptation policy is unsupported");
  const keys = [
    "policy",
    "original_sha256",
    "adapted_sha256",
    "agent_guidance_sha256",
    ...(current
      ? [
          "task_agent_guidance_sha256",
          "injected_agent_guidance_sha256",
          "guidance_policy"
        ]
      : []),
    ...(native
      ? [
          "native_instruction_channel",
          "native_instruction_sha256",
          "native_instruction_delivery"
        ]
      : [])
  ];
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !(key in record))
  )
    throw new Error("Invalid task instruction adaptation fields");
  for (const key of keys.filter((key) => key.endsWith("sha256"))) {
    if (
      record[key] === null &&
      current &&
      key !== "original_sha256" &&
      key !== "adapted_sha256"
    )
      continue;
    if (typeof record[key] !== "string" || !SHA256.test(record[key]))
      throw new Error(`Harbor task instruction adaptation ${key} is invalid`);
  }
  if (
    current &&
    record.guidance_policy !== "task-only-v1" &&
    record.guidance_policy !==
      (native ? "koed-native-instructions-v1" : "koed-mcp-exposed-v1")
  )
    throw new Error("Invalid task guidance policy");
  if (
    current &&
    (record.guidance_policy === "task-only-v1"
      ? record.injected_agent_guidance_sha256 !== null
      : record.injected_agent_guidance_sha256 === null ||
        (!native && record.agent_guidance_sha256 === null))
  )
    throw new Error("Task guidance policy does not match installed guidance");
  if (
    current &&
    (native || record.guidance_policy === "task-only-v1") &&
    record.agent_guidance_sha256 !== record.task_agent_guidance_sha256
  )
    throw new Error(
      "Task-only guidance must preserve the installed task bytes"
    );
  if (
    native &&
    (!["codex-developer-instructions", "claude-append-system-prompt"].includes(
      String(record.native_instruction_channel)
    ) ||
      record.native_instruction_delivery !== "observed" ||
      (record.guidance_policy === "koed-native-instructions-v1" &&
        record.native_instruction_sha256 === null))
  )
    throw new Error("Native instruction transport is not attested");
  return record as unknown as TaskInstructionAdaptation;
}
