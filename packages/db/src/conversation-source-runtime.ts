import { findAntigravitySourceAdapter } from "@koed-labs/shared";
import type { SourceRuntime } from "./types.js";

export const conversationSourceRuntime = (
  sourceKind: string,
  metadata?: Record<string, unknown> | null
): SourceRuntime => {
  const antigravity = findAntigravitySourceAdapter(sourceKind);
  if (antigravity) return antigravity.sourceRuntime;
  const explicit = metadata?.sourceRuntime;
  if (
    explicit === "codex" ||
    explicit === "codex-cli" ||
    explicit === "claude-code" ||
    explicit === "pi"
  )
    return explicit;
  if (
    sourceKind === "codex-cli" ||
    sourceKind === "claude-code" ||
    sourceKind === "pi"
  )
    return sourceKind;
  return "codex";
};
