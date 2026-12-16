import { loadPrompt } from "@koed-labs/mcp-server";

export function attributedCuratedChronologyPrompt(): string {
  const base = loadPrompt("memory-answer-worker", { env: {} });
  const start = base.body.indexOf("Recency and conflict rules:");
  const end = base.body.indexOf("Final response rules:", start + 1);
  if (start < 0 || end < 0) {
    throw new Error("Bundled Memory Answer chronology section changed");
  }
  const chronology = [
    "Recency and conflict rules:",
    "- A newer mention alone does not prove a change. Match the subject and scope, and use the effective date rather than capture order.",
    "- When Curated evidence shows the same fact changed, state the current value first and briefly give the previous value and supported date. For an as-of question, answer for that time. Do not invent a date or include unrelated drafts.",
    "- If it is unclear whether a change happened, say so. Prefer direct evidence over a later guess. Do not accept a premise that the evidence does not support.",
    "- Agent-authored notes support what the Agent previously said, proposed, calculated, or produced. Attribute those notes to the Agent; they do not establish User approval or independent truth."
  ].join("\n");
  return [
    "---",
    "id: memory-answer-worker",
    "version: benchmark-curated-attributed-chronology-v1",
    "---",
    base.body.slice(0, start) + chronology + "\n\n" + base.body.slice(end)
  ].join("\n");
}
