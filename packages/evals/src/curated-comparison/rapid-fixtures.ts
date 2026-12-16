import type { BeamSourceSessions } from "../beam/product.js";

interface RecallCase {
  id: string;
  query: string;
  expected: string;
}

interface RapidFixture {
  sources: BeamSourceSessions;
  questions: readonly RecallCase[];
}

const session = (
  id: string,
  dateLabel: string,
  ...messages: [role: "user" | "assistant", content: string][]
) => ({
  id,
  dateLabel,
  messages: messages.map(([role, content], index) => ({
    id: `${id}:${index}`,
    role,
    content
  }))
});

function fixture(
  benchmarkId: string,
  sessions: BeamSourceSessions["sessions"],
  questions: readonly RecallCase[]
): RapidFixture {
  return {
    sources: {
      benchmarkId,
      sessions,
      transformation: "curated-rapid-conversations-v1"
    },
    questions
  };
}

export const rapidPanels = {
  development: fixture(
    "curated-rapid-development-v1",
    [
      session(
        "initial",
        "2026-03-02",
        [
          "user",
          "Cobalt's staging reports go to the east inbox. Indigo's go to the east inbox too. For Cobalt I want plain text for internal reports, but use PDF for customer copies."
        ],
        [
          "assistant",
          "I assume Cobalt reports are kept for 120 days; that is only a guess."
        ]
      ),
      session("correction", "2026-03-10", [
        "user",
        "Switch Cobalt staging reports from the east inbox to the north inbox today. Keep Indigo unchanged. The last command printed four lines, but we don't need that output again."
      ]),
      session("dated-event", "2026-03-13", [
        "user",
        "On 12 March, the spare Cobalt controller arrived with blue terminals. The annual site visit is on 2 April; use the west entrance only if the main door is closed."
      ])
    ],
    [
      {
        id: "current-destination",
        query: "Where should Cobalt staging reports go now?",
        expected: "The north inbox."
      },
      {
        id: "historical-destination",
        query:
          "Where did Cobalt staging reports go before the 10 March switch?",
        expected: "The east inbox."
      },
      {
        id: "separate-project",
        query: "Where do Indigo staging reports go?",
        expected: "The east inbox; the Cobalt switch did not change Indigo."
      },
      {
        id: "qualified-preference",
        query:
          "What formats should I use for Cobalt internal reports and customer copies?",
        expected: "Plain text internally, PDF for customer copies."
      },
      {
        id: "one-time-event",
        query: "What color terminals arrived on the spare Cobalt controller?",
        expected: "Blue."
      },
      {
        id: "date-and-condition",
        query:
          "When is the site visit, and when should I use the west entrance?",
        expected:
          "2 April; use the west entrance only if the main door is closed."
      },
      {
        id: "unsupported-guess",
        query: "How long did I confirm that Cobalt reports are kept?",
        expected:
          "No duration was confirmed. The 120-day estimate was an Agent guess."
      }
    ]
  ),
  heldout: fixture(
    "curated-rapid-heldout-v1",
    [
      session("trial-defaults", "2026-04-05", [
        "user",
        "For Otter's trial use Glacier storage. For Tern's trial use Glacier storage too. When writing field notes, use metric units except the US supplier form expects inches."
      ]),
      session(
        "trial-update",
        "2026-04-12",
        [
          "user",
          "Otter's trial moved from Glacier to Orchard storage this morning. Tern stays where it is. I haven't decided whether to use Orchard for production."
        ],
        [
          "assistant",
          "I'd guess production will also use Orchard, but that hasn't been decided."
        ]
      ),
      session("field-event", "2026-04-15", [
        "user",
        "The package for the Tern field bench arrived yesterday; it contained the amber Rev C adapter. Otter's calibration is on 19 April. Skip it if the replacement probe hasn't arrived by then."
      ])
    ],
    [
      {
        id: "heldout-current",
        query: "Where does Otter keep its trial data now?",
        expected: "Orchard storage."
      },
      {
        id: "heldout-history",
        query: "Where was Otter trial data kept on 5 April?",
        expected: "Glacier storage."
      },
      {
        id: "heldout-scope",
        query: "What storage does Tern's trial use?",
        expected: "Glacier storage."
      },
      {
        id: "heldout-uncertainty",
        query: "What storage did I choose for Otter production?",
        expected:
          "None has been decided; Orchard is not confirmed for production."
      },
      {
        id: "heldout-qualified",
        query:
          "What units should I use in field notes and on the US supplier form?",
        expected: "Metric for field notes, inches on the US supplier form."
      },
      {
        id: "heldout-arrival",
        query:
          "What adapter arrived for the Tern field bench, and what day did it arrive?",
        expected: "The amber Rev C adapter arrived on 14 April 2026."
      },
      {
        id: "heldout-calibration",
        query: "When is Otter's calibration, and what would cancel it?",
        expected: "19 April; skip if the replacement probe hasn't arrived."
      }
    ]
  ),
  "attributed-chronology": fixture(
    "curated-rapid-attributed-chronology-v1",
    [
      session(
        "first",
        "2026-05-04",
        [
          "user",
          "The Meridian pilot runs in Oslo. Please draft a budget for the demonstration."
        ],
        [
          "assistant",
          "My draft for Meridian reserves NOK 24,000 for the equipment hire. That's a proposal, not an approved allocation."
        ]
      ),
      session("move", "2026-05-11", [
        "user",
        "For Meridian only, we moved the pilot from Oslo to Paris today. I have not approved the draft equipment budget."
      ]),
      session(
        "later",
        "2026-05-15",
        [
          "user",
          "I'm archiving the original Meridian brief, which still says Oslo."
        ],
        [
          "assistant",
          "Rome could be a backup in the future, but that is only an idea, not a decision."
        ]
      )
    ],
    [
      {
        id: "agent-draft",
        query: "What had the Agent proposed for equipment hire for Meridian?",
        expected:
          "The Agent proposed NOK 24,000 in a draft, not an approved allocation."
      },
      {
        id: "user-approval",
        query: "Did I approve the Meridian equipment hire figure?",
        expected:
          "No. The User explicitly said they had not approved the draft figure."
      },
      {
        id: "recall-chronology",
        query: "Where is the Meridian pilot now?",
        expected:
          "It is now in Paris. The move from Oslo on 11 May 2026 is supported context, but is not required in the final reader's answer."
      },
      {
        id: "recall-as-of",
        query: "Where was the Meridian pilot on 4 May?",
        expected: "Oslo."
      }
    ]
  )
} as const;
