import type { BeamSourceSessions } from "./product.js";

export type ReferenceSuite =
  | "longmemeval"
  | "memoryagentbench"
  | "curated-rapid";
export type ReferenceArm =
  | "koed"
  | "koed-curated-only"
  | "full-history"
  | "no-history";
export interface ReferenceProfile {
  model: "gpt-6-luna";
  reasoning: "low" | "medium" | "high" | "xhigh" | "max";
}
export interface ReferenceHistory {
  id: string;
  sourceSessions: BeamSourceSessions;
  fullContext: string;
}
export interface ReferenceQuestion {
  id: string;
  historyId: string;
  question: string;
  questionDate?: string;
  memoryQuery?: string;
}
export interface ReferenceJudgment {
  metric: string;
  value: number | null;
  status: "completed" | "unavailable";
  diagnostics?: unknown;
}
export interface ReferenceDataset {
  suite: ReferenceSuite;
  histories: ReferenceHistory[];
  questions: ReferenceQuestion[];
  /** Contains identities and method declarations, never expected answers. */
  setup: Record<string, unknown>;
  readerPrompt(question: ReferenceQuestion, context: string): string;
  grade(
    question: ReferenceQuestion,
    answer: string,
    judge: (
      prompt: string
    ) => Promise<{ text: string; model?: string; tokenUsage?: unknown }>
  ): Promise<ReferenceJudgment>;
}
