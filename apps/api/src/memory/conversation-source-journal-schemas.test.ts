import { describe, expect, it } from "vitest";
import {
  conversationSourceArtifactLookupSchema,
  conversationSourceArtifactSchema,
  conversationSourceCursorSchema,
  conversationSourceGenerationLookupSchema,
  conversationSourceSuccessorGenerationSchema
} from "./conversation-source-journal-schemas.js";

const artifact = {
  sourceSession: {
    externalSessionId: "session-1",
    sourceRuntime: "codex-cli",
    captureMethod: "api",
    idempotencyKey: "session-1",
    metadata: {}
  },
  sourceKind: "codex",
  externalSessionId: "session-1",
  sourceFingerprint: "1".repeat(64),
  artifactFormat: "codex_rollout_jsonl",
  artifactFormatVersion: 1,
  journalStartOffset: 0,
  journalStartLine: 0,
  liveStartOffset: 0,
  liveStartLine: 0,
  currentSourceLength: 0,
  sourceCreatedAt: "2026-08-11T00:00:00.000Z",
  redactedSourceLabel: "Conversation source"
} as const;

describe("conversation source journal component schemas", () => {
  it.each([
    "pi_capture_resume",
    "antigravity_capture_resume",
    "antigravity_app_capture_resume"
  ])("accepts only a non-backfilled %s frontier", (kind) => {
    const input = {
      expectedParentClosureHash: "a".repeat(64),
      sourceGenerationId: "11111111-1111-4111-8111-111111111111",
      originKeyId: "22222222-2222-4222-8222-222222222222",
      sourceRewrite: {
        kind,
        journalStartOffset: 200,
        journalStartLine: 4,
        liveStartOffset: 200,
        liveStartLine: 4,
        currentSourceLength: 300,
        prefixDigest: "b".repeat(64)
      }
    };
    expect(conversationSourceSuccessorGenerationSchema.parse(input)).toEqual(
      input
    );
    for (const sourceRewrite of [
      { ...input.sourceRewrite, journalStartOffset: 100 },
      { ...input.sourceRewrite, journalStartLine: 3 },
      { ...input.sourceRewrite, currentSourceLength: 199 },
      { ...input.sourceRewrite, redactedSourceLabel: "rollout-test.jsonl" }
    ])
      expect(
        conversationSourceSuccessorGenerationSchema.safeParse({
          ...input,
          sourceRewrite
        }).success
      ).toBe(false);
  });
  it("accepts canonical paginated checkpoint initialization at its live boundary", () => {
    const checkpoint = {
      consumerKind: "canonical_live",
      expectedSourceOffset: 200,
      sourceOffset: 200,
      sourceLine: 2,
      segmentIndex: 0,
      lastVerifiedDigest: "1".repeat(64),
      parserState: { historyMode: "paginated", lastRecordOrdinal: 2 }
    };
    expect(conversationSourceCursorSchema.parse(checkpoint)).toEqual(
      checkpoint
    );
    expect(
      conversationSourceCursorSchema.parse({ ...checkpoint, sourceOffset: 300 })
    ).toMatchObject({ sourceOffset: 300 });
    for (const input of [
      { ...checkpoint, sourceOffset: 100 },
      { ...checkpoint, consumerKind: "remote_processing" },
      { ...checkpoint, parserState: {} },
      { ...checkpoint, parserState: { historyMode: "legacy" } }
    ]) {
      expect(conversationSourceCursorSchema.safeParse(input).success).toBe(
        false
      );
    }
  });
  it("defaults existing artifacts and lookups to the canonical main component", () => {
    expect(conversationSourceArtifactSchema.parse(artifact)).toMatchObject({
      sourceComponentId: "main",
      sourceComponentRole: "primary",
      parentSourceComponentId: null,
      contentFraming: "jsonl"
    });
    expect(
      conversationSourceArtifactLookupSchema.parse({
        source_kind: "codex",
        external_session_id: "session-1"
      })
    ).toMatchObject({ source_component_id: "main" });
    expect(conversationSourceGenerationLookupSchema.parse({})).toEqual({
      source_component_id: "main"
    });
  });

  it("accepts Pi persistent session source tuple", () => {
    expect(
      conversationSourceArtifactSchema.parse({
        ...artifact,
        sourceSession: {
          ...artifact.sourceSession,
          sourceRuntime: "pi"
        },
        sourceKind: "pi",
        artifactFormat: "pi_session_jsonl"
      })
    ).toMatchObject({
      sourceKind: "pi",
      sourceSession: { sourceRuntime: "pi" },
      artifactFormat: "pi_session_jsonl"
    });
  });

  it.each([
    ["antigravity", "antigravity-cli", "antigravity_cli_transcript_jsonl"],
    ["antigravity-app", "antigravity-app", "antigravity_app_transcript_jsonl"]
  ])(
    "binds a %s transcript to a native Conversation and Folder",
    (sourceKind, sourceRuntime, artifactFormat) => {
      const externalSessionId = "39bdf04f-2008-4129-a62b-256e1a05ac52";
      const input = {
        ...artifact,
        sourceKind,
        artifactFormat,
        externalSessionId,
        sourceSession: {
          ...artifact.sourceSession,
          externalSessionId,
          sourceRuntime,
          cwd: "/projects/synthetic"
        }
      };
      expect(conversationSourceArtifactSchema.parse(input)).toMatchObject({
        sourceKind,
        contentFraming: "jsonl",
        sourceSession: {
          sourceRuntime,
          cwd: "/projects/synthetic"
        }
      });
      expect(
        conversationSourceArtifactLookupSchema.parse({
          source_kind: sourceKind,
          external_session_id: externalSessionId
        })
      ).toMatchObject({ source_kind: sourceKind });
      const withoutFolder = {
        ...input,
        sourceSession: { ...input.sourceSession, cwd: undefined }
      };
      expect(
        conversationSourceArtifactSchema.safeParse(withoutFolder).success
      ).toBe(sourceKind === "antigravity-app");
      const mounted = (antigravityAppWorkspacePaths: string[]) =>
        conversationSourceArtifactSchema.safeParse({
          ...input,
          sourceSession: {
            ...input.sourceSession,
            metadata: {
              ...input.sourceSession.metadata,
              antigravityAppWorkspacePaths
            }
          }
        });
      expect(
        mounted(["/projects/secondary", "/projects/synthetic"]).success
      ).toBe(sourceKind === "antigravity-app");
      expect(mounted(["/projects/other", "/projects/secondary"]).success).toBe(
        false
      );
      const history = {
        ...input,
        antigravityHistoryConsentId: "e2577a7e-5481-452f-bc57-8f4c2f9eae60",
        liveStartOffset: 50,
        liveStartLine: 1,
        currentSourceLength: 100
      };
      expect(conversationSourceArtifactSchema.parse(history)).toMatchObject({
        journalStartOffset: 0,
        liveStartOffset: 50,
        antigravityHistoryConsentId: history.antigravityHistoryConsentId
      });
      for (const bad of [
        { ...input, sourceKind: "pi" },
        { ...input, contentFraming: "immutable_blob" },
        { ...input, liveStartOffset: 50, currentSourceLength: 100 },
        { ...input, liveStartLine: 1 },
        { ...input, artifactFormat: "pi_session_jsonl" },
        {
          ...input,
          sourceSession: {
            ...input.sourceSession,
            sourceRuntime:
              sourceRuntime === "antigravity-cli"
                ? "antigravity-app"
                : "antigravity-cli"
          }
        },
        {
          ...input,
          sourceSession: { ...input.sourceSession, cwd: "relative" }
        },
        {
          ...input,
          sourceSession: { ...input.sourceSession, sourceRuntime: "codex" }
        }
      ]) {
        expect(conversationSourceArtifactSchema.safeParse(bad).success).toBe(
          false
        );
      }
    }
  );

  it("accepts a parented immutable auxiliary component and rejects bad topology", () => {
    expect(
      conversationSourceArtifactSchema.parse({
        ...artifact,
        sourceComponentId: "attachment.notes",
        sourceComponentRole: "auxiliary",
        parentSourceComponentId: "main",
        contentFraming: "immutable_blob",
        artifactFormat: "claude_attachment_blob"
      })
    ).toMatchObject({
      sourceComponentId: "attachment.notes",
      sourceComponentRole: "auxiliary",
      parentSourceComponentId: "main",
      contentFraming: "immutable_blob"
    });
    expect(() =>
      conversationSourceArtifactSchema.parse({
        ...artifact,
        sourceComponentId: "attachment.notes",
        sourceComponentRole: "auxiliary",
        parentSourceComponentId: null
      })
    ).toThrow();
  });
});
