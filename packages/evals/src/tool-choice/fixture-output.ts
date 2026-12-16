import type { ToolChoiceCall, ToolChoiceCase } from "./benchmark.js";

export function toolChoiceFixtureResult(
  answer: ToolChoiceCase["fakeMemoryAnswer"]
): NonNullable<ToolChoiceCall["returnedResult"]> {
  const payload = {
    markdown: answer.markdown,
    localMemoryWorker: {
      status: "completed" as const,
      memoryStatus: answer.memoryStatus
    },
    retrieval: { evidenceCount: answer.memoryStatus === "found" ? 1 : 0 }
  };
  return {
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }]
  };
}
