import { describe, expect, it } from "vitest";
import { resolveRecordedClaudeAuthentication } from "./claude-auth.js";

describe("recorded Claude authentication", () => {
  it("requires an explicitly provisioned token without reading host credentials", () => {
    expect(() =>
      resolveRecordedClaudeAuthentication({
        HOME: "/host",
        ANTHROPIC_API_KEY: "not-container-oauth"
      })
    ).toThrow("explicit");
    expect(
      resolveRecordedClaudeAuthentication({
        CLAUDE_CODE_OAUTH_TOKEN: "test-secret"
      })
    ).toEqual({ oauthToken: "test-secret" });
    expect(
      resolveRecordedClaudeAuthentication({
        CLAUDE_CODE_OAUTH_TOKEN: "fallback",
        KOED_EXPERIENCE_REPLAY_CLAUDE_OAUTH_TOKEN: "dedicated"
      })
    ).toEqual({ oauthToken: "dedicated" });
  });
  it("does not disclose unsafe token bytes", () => {
    expect(() =>
      resolveRecordedClaudeAuthentication({
        CLAUDE_CODE_OAUTH_TOKEN: "unsafe\nsecret"
      })
    ).toThrow("explicit");
    try {
      resolveRecordedClaudeAuthentication({
        CLAUDE_CODE_OAUTH_TOKEN: "unsafe\nsecret"
      });
    } catch (error) {
      expect(String(error)).not.toContain("unsafe");
    }
  });
});
