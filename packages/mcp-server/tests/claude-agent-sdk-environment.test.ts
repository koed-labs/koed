import { describe, expect, it } from "vitest";
import { claudeAgentSdkEnvironment } from "../src/claude-agent-sdk-environment.js";

describe("Claude Agent SDK environment", () => {
  it("passes only the bounded environment and removes provider credentials", () => {
    expect(
      claudeAgentSdkEnvironment(
        {
          HOME: "/home/alice",
          PATH: "/usr/bin",
          CLAUDE_CONFIG_DIR: "/home/alice/.claude-work",
          ANTHROPIC_API_KEY: "must-not-pass",
          DATABASE_URL: "must-not-pass",
          MEMORY_API_TOKEN: "must-not-pass"
        },
        "test"
      )
    ).toEqual({
      HOME: "/home/alice",
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/home/alice/.claude-work",
      CLAUDE_AGENT_SDK_CLIENT_APP: "koed/test",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/home/alice/.claude-work"
    });
  });

  it("uses only the explicit subscription grant for controlled Claude workers", () => {
    expect(
      claudeAgentSdkEnvironment(
        {
          KOED_BENCHMARK_CONTAINER_POLICY: "koed-clean-container-v1",
          HOME: "/tmp/role-home",
          CLAUDE_CONFIG_DIR: "/tmp/role-home/config",
          CLAUDE_CODE_OAUTH_TOKEN: "synthetic-subscription-token",
          ANTHROPIC_API_KEY: "not-admitted",
          OPENAI_API_KEY: "not-admitted",
          DATABASE_URL: "not-admitted",
          EMBEDDING_SERVICE_TOKEN: "not-admitted",
          HTTPS_PROXY: "not-admitted",
          CODEX_HOME: "/auth/other-provider"
        },
        "test"
      )
    ).toEqual({
      HOME: "/tmp/role-home",
      CLAUDE_CONFIG_DIR: "/tmp/role-home/config",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-subscription-token",
      CLAUDE_AGENT_SDK_CLIENT_APP: "koed/test",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/role-home/config"
    });
    expect(() =>
      claudeAgentSdkEnvironment(
        {
          KOED_BENCHMARK_CONTAINER_POLICY: "koed-clean-container-v1",
          ANTHROPIC_API_KEY: "not-subscription"
        },
        "test"
      )
    ).toThrow("explicit subscription grant");
  });
});
