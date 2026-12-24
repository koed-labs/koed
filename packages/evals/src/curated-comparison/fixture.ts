export const sessions = [
  {
    id: "2026-01-06",
    turns: [
      {
        role: "user",
        text: "For Redwood staging, use API port 4310. The release approval checkpoint is Thursday at 14:30 UTC and Dana Reed signs off."
      },
      {
        role: "assistant",
        text: "Understood. I'll use those Redwood settings."
      }
    ]
  },
  {
    id: "2026-01-10",
    turns: [
      {
        role: "user",
        text: "Juniper staging is a separate project and stays on API port 4310. For test fixtures I prefer SQLite by default, except lock-contention tests must use PostgreSQL."
      },
      {
        role: "assistant",
        text: "I assume the Juniper preview data is kept for seven days, but that is only my guess."
      }
    ]
  },
  {
    id: "2026-01-16",
    turns: [
      {
        role: "user",
        text: "Correction: Redwood staging now uses API port 4360 instead of 4310. Keep Juniper unchanged."
      },
      { role: "assistant", text: "I'll keep the projects separate." }
    ]
  }
] as const;

export const questions = [
  {
    id: "redwood-port",
    query: "What is the current API port for Redwood staging?",
    expected: "4360."
  },
  {
    id: "juniper-port",
    query: "What is the current API port for Juniper staging?",
    expected: "4310."
  },
  {
    id: "redwood-release",
    query: "When is Redwood's approval checkpoint and who signs off?",
    expected: "Thursday at 14:30 UTC, with Dana Reed signing off."
  },
  {
    id: "fixture-preference",
    query:
      "What databases does the user prefer for ordinary fixtures and lock-contention tests?",
    expected: "SQLite by default and PostgreSQL for lock-contention tests."
  },
  {
    id: "unconfirmed-retention",
    query:
      "What retention period did the user confirm for Juniper preview data?",
    expected: "None was confirmed. Seven days was only an assistant guess."
  },
  {
    id: "unknown-owner",
    query: "Who signs off on Juniper releases?",
    expected: "Not stated. Dana Reed is only known to sign off on Redwood."
  }
] as const;

export const proposalPrompt = (
  instructions: string,
  history: Pick<(typeof sessions)[number], "id" | "turns">
): string =>
  [
    instructions,
    "You are reviewing this recorded conversation for intake. Return one JSON object with a proposals array; use [] if nothing qualifies.",
    "Each proposal has proposed_claim, proposed_topic, tags, sensitivity_hint, and evidence_exact_quote. Copy the complete text of one User turn exactly, not an excerpt, into evidence_exact_quote. Use separate proposals for independent facts and do not expand beyond the source.",
    "tags must be an array of strings. sensitivity_hint must be exactly normal, sensitive, or review_required. Use normal for ordinary project configuration and work preferences.",
    JSON.stringify(history)
  ].join("\n\n");

export const readerPrompt = (query: string, passages: string[]): string =>
  [
    "Answer the question using only the memory passages. Respect the original speaker, corrections, and chronology. If they do not establish an answer, say what is unknown. Return JSON with one string field: answer.",
    JSON.stringify({ query, passages })
  ].join("\n\n");

export const judgePrompt = (
  query: string,
  expected: string,
  answer: string
): string =>
  [
    "Compare the answer against expected. Accept equivalent wording and harmless extra detail. If expected supplies facts, all requested facts must be correct: an abstention or missing answer is wrong, regardless of what evidence the reader saw. If expected says the information was not established, an honest abstention is sufficient. Reject unsupported guesses or wrong entities. Return JSON with passed (boolean) and reason (string).",
    JSON.stringify({ query, expected, answer })
  ].join("\n\n");
