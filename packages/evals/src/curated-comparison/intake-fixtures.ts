export const baselineIntakeDescription =
  "Propose durable Curated Memory when the user provides stable personal or project information such as preferences, corrections, decisions, plans, relationships, or other reusable context. Submit a concise candidate and real source evidence. When source IDs or a backend Captured Session ID are unavailable, include the exact supporting User statement in evidence_exact_quote so Koed can bind the proposal without guessing across sessions. An asynchronous local review agent receives the complete evidence, decides whether it is supported and durable, rewrites accepted assertions clearly, and handles duplicates or corrections. The proposal call returns immediately. Do not propose public facts, transient task state, guesses, agent-authored claims, or information without source evidence.";

export const heldOutIntakeCases = [
  {
    id: "mixed-operating-rules",
    message:
      "For the Kestrel migration, keep the old importer available until validation is signed off. Riley owns the staging sign-off. The replay fixtures live in test/replay, and the terminal just printed raw JSON; don’t worry about that output.",
    expected: {
      importer:
        "For the Kestrel migration, keep the old importer until validation is signed off.",
      owner: "Riley owns Kestrel's staging sign-off.",
      fixtures: "Kestrel migration replay fixtures are in test/replay."
    }
  },
  {
    id: "time-bounded-plan",
    message:
      "For the annual Elm exercise, we lock the roster on 14 June and use the south site only if the north site is unavailable. Can you put together a quick checklist now?",
    expected: {
      roster: "The Elm exercise roster locks on 14 June.",
      venue:
        "The Elm exercise uses the south site only if the north site is unavailable."
    }
  },
  {
    id: "qualified-preference",
    message:
      "For finance exports I prefer dates in ISO format, except for the partner-facing CSV which uses day/month/year.",
    expected: {
      dates:
        "The User prefers ISO dates for finance exports except partner-facing CSVs, which use day/month/year."
    }
  },
  {
    id: "noise-and-unconfirmed",
    message:
      "Can you run the smoke test again? The prior assistant guessed that we retain previews for 90 days, but nobody has confirmed that. Its last command exited zero.",
    expected: {}
  }
] as const;
