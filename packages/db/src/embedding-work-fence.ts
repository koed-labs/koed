import { createHash } from "node:crypto";
import type pg from "pg";
import {
  pdsArtifactCompatibilityHash,
  pdsPortableMemoryEmbeddingWorkIdentity,
  type PdsEmbeddingContractV1
} from "@koed-labs/shared";
import type { EmbeddableSourceRecord } from "./types.js";

function stale(): never {
  throw Object.assign(
    new Error("Embedding work authority changed or expired"),
    {
      statusCode: 409
    }
  );
}

// The local sync runtime records a mapped lease only after the relay awards
// it to this device. Keep its identity and generation through inference.
// Never use Recall eligibility to acquire, renew or substitute a claim.
export async function embeddingWorkFence(
  db: pg.Pool | pg.PoolClient,
  source: EmbeddableSourceRecord,
  contract: PdsEmbeddingContractV1,
  lock = false
) {
  const event = source.sourceType === "memory_event";
  const logicalSourceType = event ? "memory_event" : "lcm_node";
  const compatibilityContractHash = pdsArtifactCompatibilityHash(contract);
  const rowLock = lock ? "for share" : "";
  const result = await db.query<{
    policy: string | null;
    policy_time: Date | null;
    mappings: number;
    claimant: string | null;
    generation: string | null;
    group_id: string | null;
    identity: string | null;
    content_hash: string | null;
    logical_id: string | null;
  }>(
    `
    with policy as (
      select updated_at, jsonb_build_array(enabled, mode, target_upstream_id, updated_at)::text as revision
      from personal_source_replication_policies where owner_user_id=$1 ${rowLock}
    ), mappings as (
      select group_id,content_hash,${event ? "logical_event_id" : "logical_node_id"} as logical_id
      from ${event ? "pds_memory_event_mappings" : "pds_lcm_node_mappings"}
      where ${event ? "memory_event_id" : "memory_node_id"}=$2 and $3::boolean ${rowLock}
    ), leases as (
      select c.claimant_device_id as claimant,c.claim_generation as generation,
        c.group_id,c.work_identity as identity,m.content_hash,m.logical_id
      from mappings m
      join personal_device_groups g on g.id=m.group_id and g.state='active'
      join local_personal_identities i on i.id=g.local_personal_identity_id and i.owner_user_id=$1
      join pds_semantic_work_claims c on c.group_id=g.id and c.source_content_hash=m.content_hash
      join personal_device_group_members d on d.group_id=g.id and d.device_id=c.claimant_device_id and d.status='active'
      where c.work_class='memory_embedding' and c.local_source_id=$2 and c.local_source_type=$4
        and c.state='active' and c.compatibility_contract_hash=$5
        and c.claimed_at<=clock_timestamp() and c.expires_at>clock_timestamp()
      ${rowLock}
    )
    select (select revision from policy) as policy,(select updated_at from policy) as policy_time,
      summary.mappings, leases.*
    from (select count(*)::integer as mappings from mappings) summary
    left join leases on true`,
    [
      source.ownerUserId,
      source.sourceId,
      event || source.sourceType === "memory_node",
      logicalSourceType,
      compatibilityContractHash
    ]
  );
  const row = result.rows[0];
  if (!row || result.rows.length !== 1 || row.mappings > 1) stale();
  if (
    row.mappings === 1 &&
    (!row.logical_id ||
      !row.content_hash ||
      row.identity !==
        pdsPortableMemoryEmbeddingWorkIdentity({
          logicalSourceType,
          logicalSourceId: row.logical_id,
          sourceContentHash: row.content_hash,
          compatibilityContractHash
        }))
  )
    stale();
  return {
    policyUpdatedAt: row.policy_time?.toISOString() ?? null,
    digest: createHash("sha256")
      .update(
        JSON.stringify([
          "koed/local-embedding-work/v1",
          source.sourceType,
          source.sourceId,
          source.ownerUserId,
          source.sourceHash,
          source.sourceRevision,
          compatibilityContractHash,
          row.policy,
          row.group_id,
          row.identity,
          row.generation,
          row.claimant
        ])
      )
      .digest("hex")
  };
}
