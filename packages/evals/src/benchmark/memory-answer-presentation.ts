import {
  compactMemoryAnswerPayload,
  type MemoryAnswerWorkerResponse
} from "@koed-labs/mcp-server";
import { formatMemoryAnswerCompletion } from "@koed-labs/mcp-server/memory-answer-presentation";

export const benchmarkMemoryAnswerPresentation = {
  methodVersion: "one-shot-public-mcp-answer-only-v2",
  responseDetail: "answer_only",
  formatter: "formatMemoryAnswerCompletion",
  includeDetails: false,
  limitation:
    "One-shot recalled context, not a native tool-role invocation or interactive recall; no follow-up evidence expansion.",
  historicalResults: "Prior bare-markdown tracks remain unchanged."
} as const;

/** Match the public answer_only projection while retaining the private raw response separately. */
export function presentBenchmarkMemoryAnswer(
  result: MemoryAnswerWorkerResponse
) {
  const worker = result.localMemoryWorker;
  const publicResponse = compactMemoryAnswerPayload(result, "answer_only");
  // Blocking MCP calls return completed even when the worker reports a fallback.
  return {
    text: formatMemoryAnswerCompletion(publicResponse, "completed", {
      includeDetails: false
    }),
    rawMarkdown: result.markdown,
    diagnostics: result,
    tokenUsage: worker.tokenUsage,
    workerFallback: worker.usedFallback,
    presentation: benchmarkMemoryAnswerPresentation
  };
}
