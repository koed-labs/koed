import { describe, expect, it } from "vitest";
import {
  aiClientSourceAdapterRegistry,
  grokBuildSourceAdapters,
  assertSupportedAiClientSourceAdapter,
  isPrivacyMaterializationSourceAdapter,
  isSupportedAiClientSourceAdapter,
  resolveAiClientSourceAdapter
} from "./ai-client-source-adapters.js";

describe("AI-client source adapter registry", () => {
  it("keeps experimental Grok readers out of replication and Team admission", () => {
    expect(grokBuildSourceAdapters.cli.sourceKind).not.toBe(
      grokBuildSourceAdapters.desktop.sourceKind
    );
    for (const source of Object.values(grokBuildSourceAdapters)) {
      expect(resolveAiClientSourceAdapter(source)).toBeNull();
      expect(isPrivacyMaterializationSourceAdapter(source)).toBe(false);
    }
  });

  it("contains supported Codex, Claude Code, Pi, and Antigravity tuples", () => {
    expect(aiClientSourceAdapterRegistry).toEqual([
      {
        sourceKind: "codex",
        sourceRuntime: "codex",
        artifactFormat: "codex_rollout_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "codex-transcript-v2"
      },
      {
        sourceKind: "codex",
        sourceRuntime: "codex-cli",
        artifactFormat: "codex_rollout_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "codex-transcript-v2"
      },
      {
        sourceKind: "codex",
        sourceRuntime: "codex",
        artifactFormat: "codex_rollout_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "codex-transcript-v1"
      },
      {
        sourceKind: "codex",
        sourceRuntime: "codex-cli",
        artifactFormat: "codex_rollout_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "codex-transcript-v1"
      },
      {
        sourceKind: "claude-code",
        sourceRuntime: "claude-code",
        artifactFormat: "claude_session_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "claude-code-transcript-v1"
      },
      {
        sourceKind: "pi",
        sourceRuntime: "pi",
        artifactFormat: "pi_session_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "pi-session-v1"
      },
      {
        sourceKind: "antigravity",
        sourceRuntime: "antigravity-cli",
        artifactFormat: "antigravity_cli_transcript_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "antigravity-cli-transcript-v1"
      },
      {
        sourceKind: "antigravity-app",
        sourceRuntime: "antigravity-app",
        artifactFormat: "antigravity_app_transcript_jsonl",
        artifactFormatVersion: 1,
        sourceAdapterVersion: "antigravity-app-transcript-v1"
      }
    ]);
    expect(Object.isFrozen(aiClientSourceAdapterRegistry)).toBe(true);
    expect(
      aiClientSourceAdapterRegistry.every((adapter) => Object.isFrozen(adapter))
    ).toBe(true);
  });

  it("matches only implemented Team source sanitization format and version pairs", () => {
    expect(
      isPrivacyMaterializationSourceAdapter({
        sourceKind: "codex",
        artifactFormat: "codex_rollout_jsonl",
        artifactFormatVersion: 1
      })
    ).toBe(true);
    expect(
      isPrivacyMaterializationSourceAdapter({
        sourceKind: "claude-code",
        artifactFormat: "claude_session_jsonl",
        artifactFormatVersion: 1
      })
    ).toBe(false);
    expect(
      isPrivacyMaterializationSourceAdapter({
        sourceKind: "pi",
        artifactFormat: "pi_session_jsonl",
        artifactFormatVersion: 1
      })
    ).toBe(false);
    expect(
      isPrivacyMaterializationSourceAdapter({
        sourceKind: "antigravity",
        artifactFormat: "antigravity_cli_transcript_jsonl",
        artifactFormatVersion: 1
      })
    ).toBe(true);
    expect(
      isPrivacyMaterializationSourceAdapter({
        sourceKind: "antigravity-app",
        artifactFormat: "antigravity_app_transcript_jsonl",
        artifactFormatVersion: 1
      })
    ).toBe(true);
    expect(
      isPrivacyMaterializationSourceAdapter({
        sourceKind: "antigravity-app",
        artifactFormat: "antigravity_cli_transcript_jsonl",
        artifactFormatVersion: 1
      })
    ).toBe(false);
    expect(
      isPrivacyMaterializationSourceAdapter({
        sourceKind: "antigravity",
        artifactFormat: "antigravity_cli_transcript_jsonl",
        artifactFormatVersion: 2
      })
    ).toBe(false);
  });

  it("resolves complete tuples and rejects mixed or unknown adapters", () => {
    const claude = {
      sourceKind: "claude-code",
      sourceRuntime: "claude-code",
      artifactFormat: "claude_session_jsonl",
      artifactFormatVersion: 1,
      sourceAdapterVersion: "claude-code-transcript-v1"
    } as const;

    expect(resolveAiClientSourceAdapter(claude)).toEqual(claude);
    expect(isSupportedAiClientSourceAdapter(claude)).toBe(true);
    expect(
      isSupportedAiClientSourceAdapter({
        ...claude,
        artifactFormat: "codex_rollout_jsonl"
      })
    ).toBe(false);
    expect(() =>
      assertSupportedAiClientSourceAdapter({
        ...claude,
        sourceAdapterVersion: "future-adapter-v2"
      })
    ).toThrow("unsupported");
  });
});
