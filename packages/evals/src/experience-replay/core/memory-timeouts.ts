import {
  MEMORY_ANSWER_HARD_TIMEOUT_MAX_MS,
  MEMORY_ANSWER_TRANSPORT_OVERHEAD_MS
} from "@koed-labs/shared";

export const replayMemoryTimeouts = (timeouts: {
  setup_seconds: number;
  agent_seconds: number;
}) => {
  for (const value of [timeouts.setup_seconds, timeouts.agent_seconds]) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(
        "Replay Memory timeouts require positive integer seconds"
      );
  }
  const agentMs = timeouts.agent_seconds * 1_000;
  const workerMs = Math.min(agentMs, MEMORY_ANSWER_HARD_TIMEOUT_MAX_MS);
  const credentialLifetimeMs =
    timeouts.setup_seconds * 1_000 +
    agentMs +
    MEMORY_ANSWER_TRANSPORT_OVERHEAD_MS;
  if (!Number.isSafeInteger(credentialLifetimeMs))
    throw new Error(
      "Replay Memory credential lifetime exceeds safe integer range"
    );
  return {
    workerMs,
    transportMs: workerMs + MEMORY_ANSWER_TRANSPORT_OVERHEAD_MS,
    credentialLifetimeMs
  };
};
