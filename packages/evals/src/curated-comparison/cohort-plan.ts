import { hashValue } from "../benchmark/provenance.js";
import { resolveReferenceConfig } from "../reference-memory/config.js";
import type { ReferenceDataset } from "../reference-memory/types.js";

export function planCuratedReferenceCohort(dataset: ReferenceDataset) {
  const scheduled = new Set(
    dataset.questions.map((question) => question.historyId)
  );
  const histories = dataset.histories
    .filter((history) => scheduled.has(history.id))
    .map((history) => {
      const sessions = history.sourceSessions.sessions;
      const messages = sessions.flatMap((session) => session.messages);
      return {
        id: history.id,
        sourceSha256: hashValue(history.sourceSessions),
        sessions: sessions.length,
        userTurns: messages.filter((message) => message.role === "user").length,
        turns: messages.length,
        questions: dataset.questions.filter(
          (question) => question.historyId === history.id
        ).length
      };
    });
  if (histories.length !== scheduled.size || !histories.length)
    throw new Error("Missing or duplicate Curated Memory comparison histories");
  if (new Set(histories.map(({ id }) => id)).size !== histories.length)
    throw new Error("Duplicate Curated Memory comparison history");
  const sum = (field: "sessions" | "userTurns" | "turns" | "questions") =>
    histories.reduce((total, history) => total + history[field], 0);
  return {
    protocol: "curated-reference-cohort-plan-v1",
    benchmark: dataset.suite,
    histories,
    counts: {
      histories: histories.length,
      sessions: sum("sessions"),
      userTurns: sum("userTurns"),
      turns: sum("turns"),
      questions: sum("questions")
    },
    evaluationIdentity: hashValue(dataset.questions),
    limitation: "Counts are input work units, not token or wall-time estimates."
  };
}

export async function printCuratedReferencePlan(configFile: string) {
  const { dataset } = await resolveReferenceConfig(configFile);
  console.log(JSON.stringify(planCuratedReferenceCohort(dataset), null, 2));
  return 0;
}
