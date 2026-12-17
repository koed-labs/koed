import { describe, expect, it } from "vitest";
import { parseTaskInstructionAdaptation } from "./task-instruction-adaptation.js";

const digest = `sha256:${"a".repeat(64)}`;
const current = {
  policy: "koed-memory-eval-task-instruction-v3",
  original_sha256: digest,
  adapted_sha256: digest,
  agent_guidance_sha256: null,
  task_agent_guidance_sha256: null,
  injected_agent_guidance_sha256: null,
  guidance_policy: "task-only-v1"
};

describe("installed task guidance provenance", () => {
  it.each(["codex-developer-instructions", "claude-append-system-prompt"])(
    "requires observed native transport for %s",
    (channel) => {
      const native = {
        ...current,
        policy: "koed-memory-eval-task-instruction-v4",
        guidance_policy: "koed-native-instructions-v1",
        injected_agent_guidance_sha256: digest,
        native_instruction_channel: channel,
        native_instruction_sha256: digest,
        native_instruction_delivery: "observed"
      };
      expect(parseTaskInstructionAdaptation(native)).toEqual(native);
      expect(() =>
        parseTaskInstructionAdaptation({
          ...native,
          native_instruction_delivery: "pending"
        })
      ).toThrow();
      expect(() =>
        parseTaskInstructionAdaptation({
          ...native,
          native_instruction_sha256: null
        })
      ).toThrow();
      expect(() =>
        parseTaskInstructionAdaptation({
          ...native,
          agent_guidance_sha256: digest
        })
      ).toThrow();
    }
  );
  it("accepts cold native transport with no extra instructions", () => {
    const native = {
      ...current,
      policy: "koed-memory-eval-task-instruction-v4",
      native_instruction_channel: "codex-developer-instructions",
      native_instruction_sha256: null,
      native_instruction_delivery: "observed"
    };
    expect(parseTaskInstructionAdaptation(native)).toEqual(native);
  });
  it("records absent cold guidance and preserves task-only file identity", () => {
    expect(parseTaskInstructionAdaptation(current)).toEqual(current);
    const authored = {
      ...current,
      task_agent_guidance_sha256: digest,
      agent_guidance_sha256: digest
    };
    expect(parseTaskInstructionAdaptation(authored)).toEqual(authored);
  });
  it("requires injected and installed hashes when Koed is exposed", () => {
    expect(() =>
      parseTaskInstructionAdaptation({
        ...current,
        guidance_policy: "koed-mcp-exposed-v1"
      })
    ).toThrow();
    const exposed = {
      ...current,
      guidance_policy: "koed-mcp-exposed-v1",
      injected_agent_guidance_sha256: digest,
      agent_guidance_sha256: digest
    };
    expect(parseTaskInstructionAdaptation(exposed)).toEqual(exposed);
  });
  it("rejects contradictory cold installed bytes and unrecognized fields", () => {
    expect(() =>
      parseTaskInstructionAdaptation({
        ...current,
        agent_guidance_sha256: digest
      })
    ).toThrow();
    expect(() =>
      parseTaskInstructionAdaptation({ ...current, secret: "not allowed" })
    ).toThrow();
  });
  it("continues accepting saved v2 artifact provenance", () => {
    const legacy = {
      policy: "koed-memory-eval-task-instruction-v2",
      original_sha256: digest,
      adapted_sha256: digest,
      agent_guidance_sha256: digest
    };
    expect(parseTaskInstructionAdaptation(legacy)).toEqual(legacy);
  });
});
