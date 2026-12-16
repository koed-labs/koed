import { z } from "zod";
import type {
  ReferenceHistory,
  ReferenceProfile
} from "../reference-memory/types.js";
import { hashValue } from "../benchmark/provenance.js";
import {
  attributedChronologyPolicy,
  frozenReferenceProposalsSchema,
  type ProposerPolicy
} from "./reference-intake.js";

const rapidProposalStreamSchema = z.strictObject({
  schemaVersion: z.literal("koed-curated-rapid-proposals-v1"),
  sourceHash: z.string().length(64),
  producerSetupHash: z.string().length(64),
  sessionsHash: z.string().length(64),
  proposer: z.strictObject({
    model: z.literal("gpt-6-luna"),
    reasoning: z.enum(["low", "medium", "high", "xhigh", "max"])
  }),
  policy: z.enum(["reviewed", "proposal-only", attributedChronologyPolicy]),
  sessions: frozenReferenceProposalsSchema
});

export function verifyRapidProposalStream(
  raw: unknown,
  history: ReferenceHistory,
  proposer: ReferenceProfile,
  policy: ProposerPolicy
) {
  const stream = rapidProposalStreamSchema.parse(raw);
  if (
    stream.sourceHash !== hashValue(history.sourceSessions) ||
    stream.sessionsHash !== hashValue(stream.sessions) ||
    hashValue(stream.proposer) !== hashValue(proposer) ||
    stream.policy !== policy ||
    stream.sessions.length !== history.sourceSessions.sessions.length ||
    stream.sessions.some(
      (session, i) =>
        session.sessionId !== history.sourceSessions.sessions[i]?.id
    )
  )
    throw new Error(
      "Frozen proposals do not match the rapid fixture, proposer, policy, or source order"
    );
  return stream;
}
