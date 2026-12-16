import { createHmac } from "node:crypto";
import type pg from "pg";
import {
  decryptEnvelopeToUtf8,
  type EncryptedPayloadEnvelope,
  type EnvelopeEncryptionProvider,
  type RecommendationCard
} from "@koed-labs/shared";

export const recommendationIndexKey = (key: string) =>
  createHmac("sha256", key).update("koed/recommendations/index/v1").digest();

export interface RecommendationPreferences {
  projects: string[];
  reviewDetectorVersion?: number;
  // Keep just the last decision and receipt per suggestion. An old retry
  // carries a stale version even when a decision has since been reversed.
  decisions: Array<
    Pick<RecommendationCard, "id" | "title" | "proposal" | "decision"> & {
      projectId: string;
      requestId: string;
      expectedVersion: string;
    }
  >;
}
export async function protectPreferences(
  provider: EnvelopeEncryptionProvider,
  owner: string,
  selection: string,
  preferences: RecommendationPreferences
) {
  return provider.encrypt({
    plaintext: JSON.stringify(preferences),
    scope: { tenantId: owner, objectClass: "recommendation_preferences" },
    provenance: { rowFamily: "recommendation_pilots" },
    ciphertextLocation: "recommendation_pilots",
    aad: { owner, selection }
  });
}
export async function openPreferences(
  provider: EnvelopeEncryptionProvider,
  owner: string,
  selection: string,
  envelope: EncryptedPayloadEnvelope
) {
  if (
    envelope.scope.tenantId !== owner ||
    envelope.scope.objectClass !== "recommendation_preferences" ||
    envelope.aad.owner !== owner ||
    envelope.aad.selection !== selection ||
    envelope.provenance.rowFamily !== "recommendation_pilots"
  )
    throw new Error("Invalid recommendation preferences");
  return JSON.parse(
    await decryptEnvelopeToUtf8(provider, envelope)
  ) as RecommendationPreferences;
}

export async function exportRecommendationDecisions(
  pool: pg.Pool,
  owner: string,
  provider?: EnvelopeEncryptionProvider
) {
  const row = (
    await pool.query<{
      selection: string;
      preferences: EncryptedPayloadEnvelope;
    }>(
      "select selection,preferences from recommendation_pilots where owner_user_id=$1 and preferences is not null",
      [owner]
    )
  ).rows[0];
  if (!row) return [];
  if (!provider)
    throw new Error("Protected storage required for recommendation export");
  const { decisions } = await openPreferences(
    provider,
    owner,
    row.selection,
    row.preferences
  );
  return decisions
    .filter((d) => d.decision !== "new")
    .map(({ projectId, title, proposal, decision }) => ({
      projectId,
      title,
      proposal,
      decision
    }));
}
