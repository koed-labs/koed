import { z } from "zod";
import {
  ggufDatabaseIdentitySql as databaseIdentity,
  ggufSourceSetsSql,
  legacyGgufMatchSql,
  localPairApproved,
  releaseEmbeddingPolicy,
  type LegacyGgufEvidence
} from "@koed-labs/shared";

const sha = (expr: string) =>
  `encode(sha256(convert_to(${expr},'UTF8')),'hex')`;
// Include authority revisions even when no live claim remains. A changed
// permission or completed lease invalidates consent given before staging.
const authorityRevisions = [
  "personal_source_replication_policies",
  "personal_sync_policies",
  "personal_device_groups",
  "personal_device_group_members",
  "pds_semantic_work_claims"
]
  .map(
    (table) =>
      `(select coalesce(string_agg(xmin::text, ',' order by xmin::text),'') from public.${table})`
  )
  .join(" || ':' || ");

function auditSql(
  mixed: boolean,
  policy = releaseEmbeddingPolicy,
  history?: LegacyGgufEvidence
) {
  // A runtime switch also requires reuse permission. A Recall-only
  // observation can be reported but cannot authorize a silent rebuild.
  const admitted =
    history &&
    history.policyRevision === policy.revision &&
    (!mixed || history.work)
      ? legacyGgufMatchSql(history)
      : "false";
  const proof = mixed
    ? `'koed-mixed:' || ${sha(databaseIdentity)} || ':' || ${sha(`${databaseIdentity} || ':' ||
      (select coalesce(string_agg(digest,'' order by digest),'') from batches) || ':' || ${authorityRevisions}`)}`
    : `'koed-audit:' || ${sha(`${databaseIdentity} || ':' ||
      (select coalesce(string_agg(digest,'' order by digest),'') from batches)`)}`;
  return `
with ${ggufSourceSetsSql(mixed ? "mixed" : "gguf", policy)}, sources as (
 select case
  when bool_or(state='unsupported') then 'unsupported'
  when bool_or(state='invalid') then 'invalid'
  when bool_or(state='incomplete') then 'incomplete'
  when bool_or(state='historical' and not (${admitted})) then 'historical'
  else 'verified' end as state
 from producer_sets group by memory_node_id,memory_event_id,message_id,curated_memory_assertion_id
), batches as (
 select ${sha("string_agg(fingerprint,'' order by id)")} as digest
 from checked group by left(id::text,3)
)
select ${proof}
 || ':' || (select count(*) from sources where state='verified')
 || ':' || (select count(*) from sources where state='historical')
 || ':' || (select count(*) from sources where state='unsupported')
 || ':' || (select count(*) from sources where state='invalid')
 || ':' || (select count(*) from sources where state='incomplete')
 || ':' || (select count(*) from public.team_memory_semantic_items where embedding_state in ('embedded','processing'))
 || ':' || (select count(*) from public.pds_semantic_work_claims where work_class='memory_embedding'
   and state='active' and expires_at>now()) as audit
 ${mixed ? `, ${sha(authorityRevisions)} as authority` : ""}
from pg_catalog.pg_control_system();`;
}

export const ggufAuditSql = auditSql(false);
export function ggufHistoryAuditSql(history: LegacyGgufEvidence) {
  return auditSql(false, releaseEmbeddingPolicy, history);
}
export function mixedIndexAuditSql(
  policy = releaseEmbeddingPolicy,
  history?: LegacyGgufEvidence
) {
  return auditSql(true, policy, history);
}

const number = z
  .string()
  .regex(/^[0-9]+$/)
  .transform(Number)
  .pipe(z.number().int().nonnegative());
const fields = z.tuple([
  z.string().regex(/^[a-f0-9]{64}$/),
  number,
  number,
  number,
  number,
  number,
  number,
  number
]);
export function parseGgufAudit(value: string) {
  const [
    fingerprint,
    verified,
    historical,
    unsupported,
    invalid,
    incomplete,
    team,
    claims
  ] = fields.parse(value.split(":"));
  return {
    fingerprint,
    verified,
    historical,
    unsupported,
    invalid,
    incomplete,
    team,
    claims
  };
}

export type GgufAudit = ReturnType<typeof parseGgufAudit>;

// Only complete, local, pinned GGUF sets can reach the historical bucket.
// Preserve the stricter source-specific scope of any signed observation.
export function canReuseLegacyGguf(history?: LegacyGgufEvidence) {
  return (
    !history &&
    localPairApproved("swift-mlx", "recall") &&
    localPairApproved("swift-mlx", "work")
  );
}

export function describeGgufAudit(
  audit: GgufAudit,
  history?: LegacyGgufEvidence
) {
  const {
    verified,
    historical,
    unsupported,
    invalid,
    incomplete,
    team,
    claims
  } = audit;
  const unverified = canReuseLegacyGguf(history) ? 0 : historical;
  const eligible = verified + historical - unverified;
  const blocked = unsupported + invalid + incomplete + unverified;
  const reasons = [];
  if (unverified)
    reasons.push(
      "Historical settings cannot be verified. Keep GGUF until a matching historical rule is qualified."
    );
  if (unsupported)
    reasons.push("Check for custom models or unsupported embedding settings.");
  if (invalid || incomplete)
    reasons.push(
      "Check source revisions, vector integrity and missing chunks before retrying."
    );
  if (team)
    reasons.push("Team embeddings require a separate compatibility check.");
  if (claims) reasons.push("Wait for active embedding work to finish.");
  return {
    scope: "gguf_source_coverage",
    verified,
    historical,
    eligible,
    blocked,
    unverified,
    unsupported,
    invalid,
    incomplete,
    team,
    claims,
    message: [
      `${eligible} eligible GGUF sources, ${blocked} blocked. This audit does not authorise switching.`,
      ...reasons
    ].join(" ")
  };
}
