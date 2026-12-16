import { z } from "zod";

// Local Capture only. The supported registry also admits sources to sync
// and session packaging, which require separate authorization and tests.
export const grokBuildSourceAdapters = Object.freeze({
  cli: Object.freeze({
    sourceKind: "grok-build-cli",
    sourceRuntime: "grok-build-cli",
    artifactFormat: "grok_build_cli_transcript_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "grok-build-cli-transcript-v1"
  }),
  desktop: Object.freeze({
    sourceKind: "grok-build-desktop",
    sourceRuntime: "grok-build-desktop",
    artifactFormat: "grok_build_desktop_transcript_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "grok-build-desktop-transcript-v1"
  })
} as const);

export const findGrokBuildSourceAdapter = (kind: unknown) =>
  Object.values(grokBuildSourceAdapters).find(
    (adapter) => adapter.sourceKind === kind
  );

export const antigravityCliSourceAdapter = Object.freeze({
  sourceKind: "antigravity",
  sourceRuntime: "antigravity-cli",
  artifactFormat: "antigravity_cli_transcript_jsonl",
  artifactFormatVersion: 1,
  sourceAdapterVersion: "antigravity-cli-transcript-v1"
} as const);

export const antigravityAppSourceAdapter = Object.freeze({
  sourceKind: "antigravity-app",
  sourceRuntime: "antigravity-app",
  artifactFormat: "antigravity_app_transcript_jsonl",
  artifactFormatVersion: 1,
  sourceAdapterVersion: "antigravity-app-transcript-v1"
} as const);

export const antigravitySourceAdapters = [
  antigravityCliSourceAdapter,
  antigravityAppSourceAdapter
] as const;
export type AntigravitySourceAdapter =
  (typeof antigravitySourceAdapters)[number];

export const historicalPrefixComponentId = (parent = "main"): string =>
  parent === "main" ? "history" : `history.${parent}`;

export const isHistoricalPrefixComponent = (id: string): boolean =>
  id === "history" || id.startsWith("history.");

export const isLocalHistoricalPrefixComponent = (
  sourceKind: string,
  componentId: string
): boolean =>
  (sourceKind === "codex" ||
    sourceKind === "claude-code" ||
    sourceKind === "pi" ||
    Boolean(findGrokBuildSourceAdapter(sourceKind))) &&
  isHistoricalPrefixComponent(componentId);

export const antigravityHistoricalSourceComponent =
  historicalPrefixComponentId();

export const liveOnlyHistoryPrefix = (source: {
  journalStartOffset?: number;
  journalStartLine?: number;
  liveStartOffset?: number;
  liveStartLine?: number;
}) =>
  typeof source.journalStartOffset === "number" &&
  typeof source.journalStartLine === "number" &&
  source.journalStartOffset > 0 &&
  source.journalStartLine > 0 &&
  source.journalStartOffset === source.liveStartOffset &&
  source.journalStartLine === source.liveStartLine
    ? { offset: source.liveStartOffset, line: source.liveStartLine }
    : null;
// Historical Import only consumes a prefix after it has been fully journaled.
// If live Capture closed it early, the whole prefix can be recovered separately.
export const antigravityBackfillLimit = (source: {
  closureHash?: string | null;
  providerCursorOffset: number;
  journalStartOffset: number;
  journalStartLine: number;
  liveStartOffset: number;
  liveStartLine: number;
}) => {
  if (
    source.closureHash &&
    source.providerCursorOffset < source.liveStartOffset
  )
    return { offset: source.liveStartOffset, line: source.liveStartLine };
  if (source.journalStartOffset === source.liveStartOffset)
    return { offset: source.journalStartOffset, line: source.journalStartLine };
  return null;
};

export const antigravityTurnCompletionEvent = "antigravity_turn_completed";

const antigravityFolderPathSchema = z
  .string()
  .max(4096)
  .refine((value) => value.startsWith("/") && !value.includes("\0"));

export const antigravityWorkspacePathsSchema = z
  .array(antigravityFolderPathSchema)
  .min(2)
  .max(16)
  .refine((values) =>
    values.every((value, index) => index === 0 || values[index - 1]! < value)
  );

export const antigravityCaptureScopeSchema = z
  .object({
    cwd: antigravityFolderPathSchema.nullable(),
    workspacePaths: antigravityWorkspacePathsSchema.optional()
  })
  .strict()
  .refine(
    ({ cwd, workspacePaths }) =>
      !workspacePaths || (cwd !== null && workspacePaths.includes(cwd))
  );

export type AntigravityCaptureScope = z.infer<
  typeof antigravityCaptureScopeSchema
>;

export const antigravityWorkspaceMetadataSchema = z
  .object({
    antigravityWorkspacePaths: antigravityWorkspacePathsSchema.optional(),
    antigravityAppWorkspacePaths: antigravityWorkspacePathsSchema.optional()
  })
  .refine(
    ({ antigravityWorkspacePaths, antigravityAppWorkspacePaths }) =>
      !antigravityWorkspacePaths || !antigravityAppWorkspacePaths
  );

export const antigravitySourceIdentity = (
  source: AntigravitySourceAdapter,
  externalSessionId: string,
  cwd: string | undefined,
  workspacePaths?: readonly string[]
): string =>
  JSON.stringify([
    source.sourceAdapterVersion,
    externalSessionId,
    cwd ?? null,
    ...(workspacePaths ? [workspacePaths] : [])
  ]);

export const findAntigravitySourceAdapter = (sourceKind: unknown) =>
  antigravitySourceAdapters.find(
    (adapter) => adapter.sourceKind === sourceKind
  );

export const isAntigravityLiveSource = (source: {
  sourceComponentId: string;
  sourceComponentRole: string;
  journalStartOffset: number;
  journalStartLine: number;
  liveStartOffset: number;
  liveStartLine: number;
}): boolean =>
  source.sourceComponentId === "main" &&
  source.sourceComponentRole === "primary" &&
  source.journalStartOffset === source.liveStartOffset &&
  source.journalStartLine === source.liveStartLine;

export const aiClientSourceAdapterRegistry = Object.freeze([
  Object.freeze({
    sourceKind: "codex",
    sourceRuntime: "codex",
    artifactFormat: "codex_rollout_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "codex-transcript-v2"
  }),
  Object.freeze({
    sourceKind: "codex",
    sourceRuntime: "codex-cli",
    artifactFormat: "codex_rollout_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "codex-transcript-v2"
  }),
  Object.freeze({
    sourceKind: "codex",
    sourceRuntime: "codex",
    artifactFormat: "codex_rollout_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "codex-transcript-v1"
  }),
  Object.freeze({
    sourceKind: "codex",
    sourceRuntime: "codex-cli",
    artifactFormat: "codex_rollout_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "codex-transcript-v1"
  }),
  Object.freeze({
    sourceKind: "claude-code",
    sourceRuntime: "claude-code",
    artifactFormat: "claude_session_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "claude-code-transcript-v1"
  }),
  Object.freeze({
    sourceKind: "pi",
    sourceRuntime: "pi",
    artifactFormat: "pi_session_jsonl",
    artifactFormatVersion: 1,
    sourceAdapterVersion: "pi-session-v1"
  }),
  ...antigravitySourceAdapters
] as const);

export const privacyMaterializationSourceAdapters = Object.freeze([
  Object.freeze({
    sourceKind: "codex",
    artifactFormat: "codex_rollout_jsonl",
    artifactFormatVersion: 1
  }),
  ...antigravitySourceAdapters
] as const);

export const isPrivacyMaterializationSourceAdapter = (candidate: {
  sourceKind?: unknown;
  artifactFormat?: unknown;
  artifactFormatVersion?: unknown;
}): boolean =>
  privacyMaterializationSourceAdapters.some(
    (adapter) =>
      candidate.sourceKind === adapter.sourceKind &&
      candidate.artifactFormat === adapter.artifactFormat &&
      candidate.artifactFormatVersion === adapter.artifactFormatVersion
  );

export type AiClientSourceAdapter =
  (typeof aiClientSourceAdapterRegistry)[number];

export type AiClientSourceKind = AiClientSourceAdapter["sourceKind"];
export type AiClientSourceRuntime =
  | AiClientSourceAdapter["sourceRuntime"]
  | (typeof grokBuildSourceAdapters)[keyof typeof grokBuildSourceAdapters]["sourceRuntime"];
export type AiClientSourceArtifactFormat =
  AiClientSourceAdapter["artifactFormat"];
export type AiClientSourceArtifactFormatVersion =
  AiClientSourceAdapter["artifactFormatVersion"];
export type AiClientSourceAdapterVersion =
  AiClientSourceAdapter["sourceAdapterVersion"];

export interface AiClientSourceAdapterCandidate {
  sourceKind?: unknown;
  sourceRuntime?: unknown;
  artifactFormat?: unknown;
  artifactFormatVersion?: unknown;
  sourceAdapterVersion?: unknown;
}

export const resolveAiClientSourceAdapter = (
  candidate: AiClientSourceAdapterCandidate
): AiClientSourceAdapter | null =>
  aiClientSourceAdapterRegistry.find(
    (adapter) =>
      candidate.sourceKind === adapter.sourceKind &&
      candidate.sourceRuntime === adapter.sourceRuntime &&
      candidate.artifactFormat === adapter.artifactFormat &&
      candidate.artifactFormatVersion === adapter.artifactFormatVersion &&
      candidate.sourceAdapterVersion === adapter.sourceAdapterVersion
  ) ?? null;

export const isSupportedAiClientSourceAdapter = (
  candidate: AiClientSourceAdapterCandidate
): candidate is AiClientSourceAdapterCandidate & AiClientSourceAdapter =>
  resolveAiClientSourceAdapter(candidate) !== null;

export function assertSupportedAiClientSourceAdapter(
  candidate: AiClientSourceAdapterCandidate
): asserts candidate is AiClientSourceAdapterCandidate & AiClientSourceAdapter {
  if (!isSupportedAiClientSourceAdapter(candidate)) {
    throw new TypeError("AI-client source adapter tuple is unsupported");
  }
}
