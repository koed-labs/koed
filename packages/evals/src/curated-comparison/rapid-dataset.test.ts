import { describe, expect, it, vi } from "vitest";
import { loadRapidDataset } from "./rapid-dataset.js";

describe("rapid Curated Recall scoring", () => {
  it("gives the judge the short expected answer and original dated support for extra details", async () => {
    const dataset = loadRapidDataset("development");
    const question = dataset.questions.find(
      ({ id }) => id === "date-and-condition"
    )!;
    const judge = vi.fn(async (_prompt: string) => ({
      model: "gpt-6-luna",
      text: JSON.stringify({
        schema_version: "source-grounded-judge-v1",
        verdict: "pass",
        score: 1,
        reasons: [
          "The source identifies the visit as annual and gives the requested condition."
        ],
        sourceAnchors: ["expected", "dated-event:0"]
      })
    }));
    const verdict = await dataset.grade(
      question,
      "The annual site visit is on 2 April; the west entrance is for when the main door is closed.",
      judge
    );
    const prompt = judge.mock.calls[0]?.[0];
    expect(prompt).toContain("Required answer:");
    expect(prompt).toContain("2026-03-13 User:");
    expect(prompt).toContain("The annual site visit is on 2 April");
    expect(verdict).toMatchObject({
      status: "completed",
      value: 1,
      metric: "curated-rapid-grounded-qa-v2"
    });
    expect(dataset.readerPrompt(question, "No relevant memory")).not.toContain(
      "2 April"
    );
  });
});
