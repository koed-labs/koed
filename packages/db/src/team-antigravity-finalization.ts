import {
  calculateConversationSourceRootDigest,
  canonicalizeConversationSourceClosureManifest,
  CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
  findAntigravitySourceAdapter,
  parseConversationSourceReplicationManifest,
  type ConversationSourceClosureManifest,
  type DeviceBoundSourceSigner
} from "@koed-labs/shared";
import type pg from "pg";
import { createConversationSourceJournalRepository } from "./conversation-source-journal-repository.js";
import { createSavepointPool } from "./savepoint-pool.js";
import type { ActorContext } from "./types.js";

export type TeamAntigravityClosureSigner = (input: {
  sourceGenerationId: string;
  originKeyId: string;
}) => Pick<DeviceBoundSourceSigner, "publicKey" | "sign">;

export const finalizeTeamAntigravityFrontier = async (input: {
  client: pg.PoolClient;
  actor: ActorContext;
  sessionId: string;
  signerFor: TeamAntigravityClosureSigner;
}): Promise<void> => {
  const { client, actor, sessionId } = input;
  const {
    rows: [candidate]
  } = await client.query<{ id: string }>(
    `select artifact.id from conversation_source_artifacts artifact
      join conversation_source_consumer_cursors cursor
        on cursor.artifact_id=artifact.id and cursor.consumer_kind='canonical_live'
       and cursor.source_offset=artifact.provider_cursor_offset
       and cursor.source_line=artifact.provider_cursor_line
      join conversation_source_segments terminal
        on terminal.artifact_id=artifact.id
       and terminal.segment_index=artifact.current_journal_sequence
       and terminal.source_end_offset=artifact.provider_cursor_offset
       and terminal.source_end_line=artifact.provider_cursor_line
       and terminal.segment_index=cursor.segment_index
       and terminal.plaintext_digest=cursor.last_verified_digest
       and terminal.signed_manifest ? 'antigravityCompletedTurn'
     where artifact.owner_user_id=$1 and artifact.session_id=$2
       and artifact.source_kind in ('antigravity','antigravity-app')
       and artifact.lifecycle='active' and artifact.origin_key_status='active'
       and artifact.replica_role='origin_local' and artifact.source_component_id='main'
       and artifact.source_component_role='primary'
       and artifact.journal_start_offset=artifact.live_start_offset
       and artifact.journal_start_line=artifact.live_start_line
       and not exists (
         select 1 from conversation_source_artifacts sibling
          where sibling.owner_user_id=artifact.owner_user_id
            and sibling.logical_source_id=artifact.logical_source_id
            and sibling.source_generation_id=artifact.source_generation_id
            and sibling.id<>artifact.id
       )
     order by artifact.source_created_at desc, artifact.created_at desc, artifact.id desc
     limit 1 for update of artifact`,
    [actor.userId, sessionId]
  );
  if (!candidate) return;
  const journal = createConversationSourceJournalRepository(
    createSavepointPool(client, "team_source")
  );
  const artifact = await journal.getConversationSourceArtifact(
    actor,
    candidate.id
  );
  if (!artifact) return;
  const source = findAntigravitySourceAdapter(artifact.sourceKind);
  if (
    !source ||
    artifact.sourceAdapterVersion !== source.sourceAdapterVersion ||
    artifact.artifactFormat !== source.artifactFormat
  )
    return;
  let signer: ReturnType<TeamAntigravityClosureSigner>;
  try {
    signer = input.signerFor({
      sourceGenerationId: artifact.sourceGenerationId,
      originKeyId: artifact.originKeyId
    });
  } catch {
    // A backend without the pinned origin key cannot close a device's source.
    return;
  }
  if (signer.publicKey !== artifact.originPublicKey) return;
  const { rows: segments } = await client.query<{
    segment_index: number;
    content_digest: string;
    signed_manifest: unknown;
  }>(
    `select segment_index, content_digest,
            case when segment_index=$2 then signed_manifest end as signed_manifest
       from conversation_source_segments
      where artifact_id=$1 order by segment_index`,
    [artifact.id, artifact.currentJournalSequence]
  );
  const last = segments.at(-1);
  if (!last || segments.length !== artifact.currentJournalSequence + 1) return;
  const terminal = parseConversationSourceReplicationManifest(
    last.signed_manifest
  );
  const proof = terminal.antigravityCompletedTurn;
  if (
    !proof ||
    proof.startOffset < artifact.liveStartOffset ||
    proof.endOffset !== artifact.providerCursorOffset ||
    terminal.endItemCursor !== artifact.providerCursorLine ||
    terminal.logicalSourceId !== artifact.logicalSourceId ||
    terminal.sourceGenerationId !== artifact.sourceGenerationId ||
    terminal.originKeyId !== artifact.originKeyId ||
    terminal.sourceFormat !== artifact.artifactFormat ||
    terminal.adapterVersion !== artifact.sourceAdapterVersion
  )
    return;
  const manifest: ConversationSourceClosureManifest = {
    protocol: CONVERSATION_SOURCE_REPLICATION_PROTOCOL,
    sourceComponentSchemaVersion: 1,
    sourceComponentId: artifact.sourceComponentId,
    sourceComponentRole: artifact.sourceComponentRole,
    parentSourceComponentId: artifact.parentSourceComponentId,
    contentFraming: artifact.contentFraming,
    logicalSourceId: artifact.logicalSourceId,
    sourceGenerationId: artifact.sourceGenerationId,
    originKeyId: artifact.originKeyId,
    segmentCount: segments.length,
    endByteCursor: artifact.providerCursorOffset,
    endItemCursor: artifact.providerCursorLine,
    chainHeadDigest: last.content_digest,
    sourceRootDigest: calculateConversationSourceRootDigest(
      segments.map(({ content_digest }) => content_digest)
    ),
    sourceCreatedAt: artifact.sourceCreatedAt,
    closedAt: new Date().toISOString(),
    priorGenerationClosure:
      artifact.priorGenerationClosure as ConversationSourceClosureManifest["priorGenerationClosure"]
  };
  await journal.finalizeConversationSourceArtifact(actor, {
    artifactId: artifact.id,
    signedClosure: {
      manifest,
      signature: signer.sign(
        Buffer.from(
          canonicalizeConversationSourceClosureManifest(manifest),
          "utf8"
        )
      )
    }
  });
};
