import { hashValue } from "../benchmark/provenance.js";
import type { BeamDataset, BeamQuestion } from "./dataset.js";

export const BEAM_DATASET_VARIANTS = ["upstream", "koed-errata-v1"] as const;
export type BeamDatasetVariant = (typeof BEAM_DATASET_VARIANTS)[number];

/** Local adaptation of BEAM by Mohammad Tavakoli et al., CC-BY-SA-4.0.
 * Original data remains external; this correction changes evaluator fields only.
 */
export const BEAM_ERRATA_V1 = {
  version: "koed-errata-v1",
  repository: "https://github.com/mohammadtavakoli78/BEAM",
  revision: "b2da22eac88bb0874c64665f13457eb99835774a",
  license: "CC-BY-SA-4.0",
  dataset: "100K/1",
  chatSha256:
    "ea71efd5dcc13f7366d3737b45d532eadb3d1497f3d6f23d1fa1c4004d5ffdf2",
  questionsSha256:
    "047398ff1497674b11585e7b4829c3d64d2d5e63f7f3572c826b73ca1faaf898",
  questionId: "q019",
  originalQuestionSha256:
    "3aff37626de0947817add5630fb6d1488c01bc763555e3a18ce40a30f868ff9e",
  rationale:
    "The upstream question leaves the schedule unspecified and mixes four/eight weeks. Scope to the initial project schedule: January 15 to March 15, 2024 is 60 elapsed days. The later MVP plan has a different April deadline.",
  sourceMessages: [
    { id: "0", pointer: "/0/turns/0/0" },
    { id: "2", pointer: "/0/turns/0/2" },
    { id: "3", pointer: "/0/turns/0/3" }
  ],
  replacement: {
    id: "q019",
    category: "temporal_reasoning",
    question:
      "In the initial project schedule, how many weeks are there between finishing the transaction management features and the final deployment deadline?",
    rubric: [
      "The response should give the initial project schedule's duration: 60 days, equivalent to 8 weeks and 4 days (about 8.57 or 8.6 weeks), between January 15 and March 15, 2024. Accept equivalent durations without requiring the dates to be repeated. Exactly 4 weeks, exactly 8 weeks, or the later MVP schedule's 13 weeks does not satisfy this criterion."
    ],
    evaluatorFields: {
      answer:
        "8 weeks and 4 days (60 days), from January 15 to March 15, 2024, in the initial project schedule.",
      difficulty: "easy",
      temporal_type: "duration_calculation",
      time_points: [
        "January 15, 2024: planned transaction management completion in the initial project schedule",
        "March 15, 2024: planned final deployment deadline in the initial project schedule"
      ],
      conversation_references: [
        "Initial project schedule: messages 0, 2 and 3"
      ],
      calculation_required:
        "March 15, 2024 minus January 15, 2024 = 60 elapsed days = 8 weeks and 4 days (approximately 8.57 weeks).",
      source_chat_ids: { first_event: [2], second_event: [0] }
    }
  } satisfies BeamQuestion
} as const;

export interface BeamErrataProvenance {
  variant: "koed-errata-v1";
  profileSha256: string;
  effectiveQuestionsSha256: string;
  applied: {
    questionId: string;
    originalQuestionSha256: string;
    correctedQuestionSha256: string;
  }[];
}

/** Called only after the loader has verified upstream bytes and structure. */
export function applyBeamDatasetVariant(
  dataset: BeamDataset,
  variant: BeamDatasetVariant
): BeamDataset {
  if (variant === "upstream") return dataset;
  if (variant !== BEAM_ERRATA_V1.version)
    throw new Error("Unsupported BEAM dataset variant");
  const applied: BeamErrataProvenance["applied"] = [];
  let questions = dataset.questions;
  if (dataset.provenance.dataset === BEAM_ERRATA_V1.dataset) {
    for (const key of [
      "repository",
      "revision",
      "chatSha256",
      "questionsSha256"
    ] as const) {
      if (dataset.provenance[key] !== BEAM_ERRATA_V1[key])
        throw new Error(`BEAM erratum upstream ${key} mismatch`);
    }
    const original = questions.filter(
      (question) => question.id === BEAM_ERRATA_V1.questionId
    );
    if (
      original.length !== 1 ||
      hashValue(original[0]) !== BEAM_ERRATA_V1.originalQuestionSha256
    )
      throw new Error("BEAM erratum original question mismatch");
    const corrected = structuredClone(BEAM_ERRATA_V1.replacement);
    questions = questions.map((question) =>
      question.id === corrected.id ? corrected : question
    );
    applied.push({
      questionId: corrected.id,
      originalQuestionSha256: BEAM_ERRATA_V1.originalQuestionSha256,
      correctedQuestionSha256: hashValue(corrected)
    });
  }
  return {
    ...dataset,
    questions,
    provenance: {
      ...dataset.provenance,
      rubricItems: questions.reduce(
        (sum, question) => sum + question.rubric.length,
        0
      ),
      errata: {
        variant,
        profileSha256: hashValue(BEAM_ERRATA_V1),
        effectiveQuestionsSha256: hashValue(questions),
        applied
      }
    }
  };
}
