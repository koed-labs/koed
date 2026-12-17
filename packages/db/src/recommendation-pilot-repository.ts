import {
  openPreferences,
  protectPreferences
} from "./recommendation-preferences.js";
import { randomUUID, createHmac } from "node:crypto";
import type pg from "pg";
import {
  reviewDetectorVersion,
  reviewLeads,
  reviewText,
  planPreferenceReview,
  reviewRevision,
  type ReviewLead,
  type ReviewRule,
  preferenceDetectorVersion,
  preferenceLimits,
  preferencePosting,
  rankPreferences,
  activitySignal,
  activityRecommendations,
  type ActivitySignal,
  type PreferenceDigest,
  type PreferencePosting
} from "@koed-labs/core/recommendations";
import {
  decryptEnvelopeToUtf8,
  type RecommendationInput,
  type RuntimeReviewInput,
  type ReviewPacket,
  type RecommendationResult,
  type EncryptedPayloadEnvelope,
  type EnvelopeEncryptionProvider
} from "@koed-labs/shared";
import {
  handlePreferenceReview,
  settleReviewUsage
} from "./recommendation-review.js";
import { createDb } from "./connection.js";
import { CURRENT_CONVERSATION_PROJECTION_VERSION } from "./conversation-semantic-projection.js";
import { decryptAuthorizedEncryptedFieldPayloadWithClient } from "./encrypted-payload-repository.js";
import { personalProjectCatalogReadySql } from "./personal-membership-selection-sql.js";
import {
  personalSessionProjectMembershipSql,
  personalSourceSelectionSql
} from "./personal-selection-sql.js";
import { verifyRecommendationProjection } from "./recommendation-projection.js";
import {
  recommendationEventGuard,
  recommendationLinkGuard,
  type RecommendationStorageSnapshot
} from "./recommendation-snapshot-repository.js";
import { createSettingsRepository } from "./settings-repository.js";
import { authorizePersonalApiTokenReadOnly } from "./user-api-token-repository.js";
import { isRecord } from "./value-helpers.js";

export interface RecommendationPilotAccess {
  ownerUserId: string;
  tokenHash: string;
}
export interface RecommendationPilotScan extends RecommendationPilotAccess {
  projectIds: readonly string[];
  indexKey: Uint8Array;
  provider: EnvelopeEncryptionProvider;
  // Trusted, in-process study only. No client or HTTP input exposes these fields.
  study?: {
    until: Date;
    observe: (example: {
      text: string;
      occurrence: string;
      conversation: string;
      projects: string[];
      day: number;
    }) => void;
  };
}
const pageSize = 100;
const byteLimit = 1024 * 1024;
const pageDeadlineMs = 5_000;
const windowMs = 90 * 86_400_000;
type State = {
  run_id: string | null;
  generation: string;
  cursor: string | null;
  scan_until: Date;
  seeded: boolean;
  selection: string;
  preferences: EncryptedPayloadEnvelope | null;
};
type Observation = {
  exact?: PreferencePosting;
  activity?: ActivitySignal;
  leads?: ReviewLead[];
};
type EventRow = RecommendationStorageSnapshot["events"][number];
type Link = RecommendationStorageSnapshot["projectionLinks"][number];
type Source = Omit<EventRow, "payload"> &
  Omit<Link, "event_id"> & {
    source_hash: string; // Required by the projected User-turn SQL predicate.
    item_hash: string;
    logical_session_id: string;
    project_ids: string[];
    bytes: number;
    encrypted: boolean;
  };

async function transaction<T>(
  pool: pg.Pool,
  access: RecommendationPilotAccess,
  work: (client: pg.PoolClient) => Promise<T>
) {
  const client = await pool.connect();
  try {
    await client.query("begin isolation level repeatable read");
    await client.query("set local statement_timeout='5s'");
    await client.query("set local lock_timeout='500ms'");
    const lock = await client.query<{ held: boolean }>(
      "select pg_try_advisory_xact_lock(hashtextextended($1,0)) held",
      ["recommendations:" + access.ownerUserId]
    );
    if (!lock.rows[0]?.held) throw new Error("Recommendation pilot busy");
    if (
      !(await authorizePersonalApiTokenReadOnly(
        createDb(client),
        access.ownerUserId,
        access.tokenHash
      ))
    )
      throw new Error("Recommendation pilot authorization denied");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function requireScope(
  client: pg.PoolClient,
  owner: string,
  projects: string[]
) {
  const result = await client.query(
    `select p.project_id from personal_named_projects p
    where p.owner_user_id=$1 and p.project_id=any($2::uuid[]) and p.deleted_at is null
    and ${personalProjectCatalogReadySql("p")}
    and (inet_server_addr() is null or inet_server_addr() in ('127.0.0.1'::inet,'::1'::inet))
    and (select count(*)=1 and bool_and(profile='local_personal' and disabled_at is null)
      from deployment_identities where locality='local')
    and not exists(select 1 from deployment_identities where locality='remote' and disabled_at is null)
    and not exists(select 1 from personal_device_groups)
    and not exists(select 1 from personal_source_replication_policies where owner_user_id=$1 and enabled)
    and not exists(select 1 from cross_identity_sync_relationships where local_user_id=$1)
    and not exists(select 1 from memory_replicas where owner_user_id=$1 and replica_role='target')`,
    [owner, projects]
  );
  if (
    !projects.length ||
    projects.length > 16 ||
    result.rowCount !== projects.length
  )
    throw new Error(
      "Recommendation pilot requires standalone local Personal Projects"
    );
}

// One whole user item must have exactly one derived source. Reject ambiguous
// units before reading their payload, even if one link would be admissible.
async function authorizedSources(
  client: pg.PoolClient,
  owner: string,
  projects: string[],
  ids: string[],
  from: Date,
  until: Date
) {
  const rows = await client.query<Source>(
    `
    select me.id,me.session_id,me.source_hash,me.captured_at,me.include_in_embedding,me.include_in_lcm,
      coalesce(me.source_event_time,me.captured_at) occurred_at, s.logical_session_id,
      membership.project_ids,ci.id source_id,ci.source_hash item_hash,
      coalesce(ci.metadata->>'canonicalConversationItemKey',ci.canonical_item_key) source_identity,
      ci.event_time,ci.source_sequence::text,ci.transport_chunk_count,true eligible,
      me.payload->>'contentEncrypted'='true' encrypted,
      case when me.payload->>'contentEncrypted'='true' then
        (select octet_length(f.ciphertext) from encrypted_field_payloads f
          where f.owner_user_id=$1 and f.source_table='memory_events' and f.source_column='payload'
          and f.source_id=me.id and f.invalidated_at is null and f.encryption_scope='personal' limit 1)
        else octet_length(me.payload::text) end bytes
    from memory_events me
    join sessions s on s.owner_user_id=me.owner_user_id and s.id=me.session_id
      and s.parent_session_id is null and s.parent_external_thread_id is null
      and s.thread_source is distinct from 'subagent'
      and coalesce(s.metadata->>'threadKind','conversation')='conversation'
      and coalesce(s.metadata->>'thread_kind','conversation')='conversation'
      and coalesce(s.source_metadata->>'threadKind','conversation')='conversation'
      and coalesce(s.source_metadata->>'thread_kind','conversation')='conversation'
      and s.source_metadata#>'{source,subagent}' is null and s.metadata#>'{source,subagent}' is null
      and not (s.metadata ?| array['approvalActivity','approvalReview','approvalHelperConversation','recommendationReview','generatedRecommendation','reviewerSession'])
    join memory_event_sources link on link.memory_event_id=me.id
    join conversation_items ci on ci.id=link.conversation_item_id
    cross join lateral (select array_agg(p.project_id order by p.project_id) project_ids
       from personal_named_projects p where p.project_id=any($6::uuid[])
       and ${personalSessionProjectMembershipSql("s", "p")}) membership
    where me.owner_user_id=$1 and me.id=any($2::uuid[]) and me.visibility='personal'
      and coalesce(me.source_event_time,me.captured_at)>=$3 and coalesce(me.source_event_time,me.captured_at)<$4
      and me.source_hash like 'projection:%user_turn:%'
      and membership.project_ids is not null and ${personalSourceSelectionSql("s", "$7")}
      and ${recommendationEventGuard} and ${recommendationLinkGuard}
      and ci.transport_chunk_count=1
      and (select count(*) from memory_event_sources l where l.memory_event_id=me.id
        and l.source_role is distinct from 'supporting_context')=1`,
    [
      owner,
      ids,
      from,
      until,
      CURRENT_CONVERSATION_PROJECTION_VERSION,
      projects,
      JSON.stringify({ ownerUserId: owner, searchDomain: "global" })
    ]
  );
  return new Map(rows.rows.map((row) => [row.id, row]));
}

async function hydrate(
  client: pg.PoolClient,
  scan: RecommendationPilotScan,
  row: Source,
  digest: PreferenceDigest,
  observe?: NonNullable<RecommendationPilotScan["study"]>["observe"]
) {
  const payload: unknown = row.encrypted
    ? (
        await decryptAuthorizedEncryptedFieldPayloadWithClient(
          client,
          { userId: scan.ownerUserId },
          scan.provider,
          {
            sourceTable: "memory_events",
            sourceId: row.id,
            sourceColumn: "payload"
          }
        )
      )?.plaintext
    : (
        await client.query<{ payload: unknown }>(
          "select payload from memory_events where owner_user_id=$1 and id=$2",
          [scan.ownerUserId, row.id]
        )
      ).rows[0]?.payload;
  if (
    !isRecord(payload) ||
    typeof payload.content !== "string" ||
    payload.content === "[koed encrypted memory event]"
  )
    return { gap: true };
  const meta = payload.metadata;
  if (
    !isRecord(meta) ||
    meta.projectionVersion !== CURRENT_CONVERSATION_PROJECTION_VERSION ||
    meta.recommendationReview ||
    meta.generatedRecommendation ||
    meta.reviewerSession
  )
    return {};
  const proof = verifyRecommendationProjection({ ...row, payload }, [
    { ...row, event_id: row.id, source_hash: row.item_hash }
  ]);
  if (!proof?.completeText || !proof.logicalIdentity) return {};

  const input = {
    text: proof.completeText,
    logicalSessionId: row.logical_session_id,
    logicalIdentity: proof.logicalIdentity,
    projectIds: row.project_ids,
    occurredAt: row.occurred_at
  };
  const exact = preferencePosting(input, digest);
  const activity = activitySignal(input, digest);
  const leads = reviewLeads(input, digest);
  const body = leads.length || observe ? reviewText(input.text) : undefined;
  if (body && observe) {
    observe({
      text: body,
      occurrence: digest(
        "occurrence",
        input.logicalSessionId,
        input.logicalIdentity
      ),
      conversation: digest("conversation", input.logicalSessionId),
      projects: input.projectIds,
      day: Math.floor(input.occurredAt.getTime() / 86400000)
    });
  }
  return {
    body,
    posting:
      exact || activity || leads.length ? { exact, activity, leads } : undefined
  };
}

async function checkScan(client: pg.PoolClient, scan: RecommendationPilotScan) {
  const owner = scan.ownerUserId;
  const projects = [...new Set(scan.projectIds)].sort();
  if (!scan.provider || scan.indexKey.length < 32)
    throw new Error("Missing recommendation index key");
  await requireScope(client, owner, projects);
  const digest: PreferenceDigest = (domain, ...parts) =>
    createHmac("sha256", scan.indexKey)
      .update(JSON.stringify(["koed/recommendations", owner, domain, ...parts]))
      .digest("base64url");
  const selection = digest(
    "selection",
    preferenceDetectorVersion,
    "activity-v2",
    CURRENT_CONVERSATION_PROJECTION_VERSION,
    ...projects
  );
  return { owner, projects, selection, digest };
}

// Registration is separate from page processing. A stale worker cannot recreate
// erased state, resume a paused scan or acknowledge a newer run's work.
export function beginRecommendationPilot(
  pool: pg.Pool,
  scan: RecommendationPilotScan
) {
  return transaction(pool, scan, async (client) => {
    const { owner, selection, projects } = await checkScan(client, scan);
    const preferences = await protectPreferences(
      scan.provider,
      owner,
      selection,
      { projects, decisions: [], reviewDetectorVersion }
    );
    const runId = randomUUID();
    const result = await client.query<Pick<State, "preferences">>(
      `insert into recommendation_pilots as p(owner_user_id,selection,scan_until,run_id,preferences)
      values($1,$2,now(),$3,$4) on conflict(owner_user_id) do update
      set run_id=excluded.run_id, scan_until=case when p.run_id is null then now() else p.scan_until end
      where p.selection=excluded.selection returning preferences`,
      [owner, selection, runId, preferences]
    );
    if (!result.rowCount)
      throw new Error("Erase the old pilot before changing scope or key");
    const envelope = result.rows[0]!.preferences;
    const previous = envelope
      ? await openPreferences(scan.provider, owner, selection, envelope)
      : { projects, decisions: [] };
    if ((previous.reviewDetectorVersion ?? 1) > reviewDetectorVersion)
      throw new Error("A newer recommendation worker is required");
    if (previous.reviewDetectorVersion !== reviewDetectorVersion) {
      // Recheck even empty observations. They may now have eligible cues.
      // Preserve the generation so unchanged sources can reuse verified votes.
      const upgraded = await protectPreferences(
        scan.provider,
        owner,
        selection,
        {
          ...previous,
          reviewDetectorVersion
        }
      );
      await client.query(
        "update recommendation_pilots set preferences=$2 where owner_user_id=$1",
        [owner, upgraded]
      );
      await client.query(
        "update recommendation_observations set retry_at=now() where owner_user_id=$1",
        [owner]
      );
    }
    return runId;
  });
}

export function pauseRecommendationPilot(
  pool: pg.Pool,
  access: RecommendationPilotAccess
) {
  return transaction(pool, access, async (client) => {
    await client.query(
      `update recommendation_pilots set run_id=null,generation=generation+1,
      cursor=null,seeded=false,scan_until=now() where owner_user_id=$1 and run_id is not null`,
      [access.ownerUserId]
    );
  });
}

// The transaction is the lease. A competing writer changing a pending row
// causes a serialization failure, never a lost wake-up. No external calls.
export function advanceRecommendationPilot(
  pool: pg.Pool,
  scan: RecommendationPilotScan,
  runId: string
) {
  return transaction(pool, scan, async (client) => {
    const started = performance.now();
    const { owner, projects, digest, selection } = await checkScan(
      client,
      scan
    );
    const state = (
      await client.query<State>(
        "select * from recommendation_pilots where owner_user_id=$1",
        [owner]
      )
    ).rows[0];
    if (
      !state ||
      !state.run_id ||
      state.run_id !== runId ||
      state.selection !== selection
    )
      throw new Error("Stale recommendation scan or scope");
    const now = (await client.query<{ at_time: Date }>("select now() at_time"))
      .rows[0]!.at_time;
    const until = scan.study?.until ?? (state.seeded ? now : state.scan_until);
    const from = new Date(until.getTime() - windowMs);
    if (!state.seeded) {
      const events = await client.query<{ id: string }>(
        `select id from memory_events where owner_user_id=$1 and visibility='personal'
         and source_hash like 'projection:%user_turn:%'
         and ($2::uuid is null or id>$2) and coalesce(source_event_time,captured_at)>=$3 and coalesce(source_event_time,captured_at)<$4
         order by id limit $5`,
        [owner, state.cursor, from, until, pageSize]
      );
      const ids = events.rows.map((r) => r.id);
      await client.query(
        `insert into recommendation_observations(owner_user_id,event_id)
        select $1,id from unnest($2::uuid[]) id on conflict do nothing`,
        [owner, ids]
      );
      const done = ids.length < pageSize;
      await client.query(
        "update recommendation_pilots set cursor=$2,seeded=$3 where owner_user_id=$1",
        [owner, done ? null : ids.at(-1), done]
      );
      return { phase: "backfill" as const, processed: ids.length };
    }
    const expired = await client.query(
      `delete from recommendation_observations where owner_user_id=$1 and event_id in (
      select o.event_id from recommendation_observations o join memory_events me on me.owner_user_id=o.owner_user_id and me.id=o.event_id
      where o.owner_user_id=$1 and coalesce(me.source_event_time,me.captured_at)<$2 limit $3)`,
      [owner, from, pageSize]
    );
    if (expired.rowCount)
      return { phase: "expiry" as const, processed: expired.rowCount };
    const pending = await client.query<{
      id: string;
      at: Date;
      previous: EncryptedPayloadEnvelope | null;
    }>(
      `select o.event_id id,coalesce(me.source_event_time,me.captured_at) at,
        case when o.generation=$2 then o.posting end as previous
      from recommendation_observations o join memory_events me on me.owner_user_id=o.owner_user_id and me.id=o.event_id
      where o.owner_user_id=$1 and (o.generation<>$2 or o.retry_at<=$3)
      order by o.generation,o.event_id limit $4`,
      [owner, state.generation, now, pageSize]
    );
    if (!pending.rowCount) {
      // Reconcile missed inserts (including a writer already in flight at opt-in).
      const missed = await client.query(
        `insert into recommendation_observations(owner_user_id,event_id)
        select $1,me.id from memory_events me where me.owner_user_id=$1 and me.visibility='personal'
        and me.source_hash like 'projection:%user_turn:%'
        and coalesce(me.source_event_time,me.captured_at)>=$2 and coalesce(me.source_event_time,me.captured_at)<$3
        and not exists(select 1 from recommendation_observations o where o.owner_user_id=$1 and o.event_id=me.id)
        limit $4 on conflict do nothing`,
        [owner, from, until, pageSize]
      );
      if (missed.rowCount)
        return { phase: "reconcile" as const, processed: missed.rowCount };
      const gaps = Number(
        (
          await client.query<{ n: string }>(
            "select count(*) n from recommendation_observations where owner_user_id=$1 and gap",
            [owner]
          )
        ).rows[0]!.n
      );
      if (gaps)
        return {
          phase: "partial" as const,
          processed: 0,
          gaps,
          limitExceeded: false
        };
      const index = await readIndex(client, scan, state, started);
      if (!index)
        return {
          phase: "partial" as const,
          processed: 0,
          gaps,
          limitExceeded: true
        };
      const active = [...index.values()].flatMap((x) =>
        x.exact ? [x.exact] : []
      );
      const activity = [...index.values()].flatMap((x) =>
        x.activity ? [x.activity] : []
      );
      const suggestions = new Set(
        projects.flatMap((id) =>
          activityRecommendations(activity, digest("project", id), digest).map(
            (r) => r.card.title
          )
        )
      ).size;
      const result = rankPreferences(active, digest);
      return {
        phase: "complete" as const,
        processed: 0,
        suggestions,
        ...result
      };
    }
    const rows = await authorizedSources(
      client,
      owner,
      projects,
      pending.rows.map((r) => r.id),
      from,
      until
    );
    const settings = createSettingsRepository(createDb(client));
    const policies = new Map<
      string,
      Awaited<ReturnType<typeof settings.getEffectiveCapturePolicy>>
    >();
    let bytes = 0;
    const updates: {
      id: string;
      posting?: EncryptedPayloadEnvelope;
      retry?: string;
      gap?: boolean;
    }[] = [];
    for (const { id, at, previous } of pending.rows) {
      if (updates.length && performance.now() - started > pageDeadlineMs) break;
      const row = rows.get(id);
      if (!row) {
        updates.push({
          id,
          retry:
            at >= until ? new Date(at.getTime() + 1).toISOString() : undefined
        });
        continue;
      }
      const policy =
        policies.get(row.session_id) ??
        (await settings.getEffectiveCapturePolicy(
          { userId: owner },
          { sessionId: row.session_id },
          now.getTime()
        ));
      policies.set(row.session_id, policy);
      if (
        policy.paused ||
        policy.captureState !== "enabled" ||
        policy.visibility !== "personal"
      ) {
        updates.push({ id, retry: policy.pauseUntil ?? undefined });
        continue;
      }
      if (!row.bytes || row.bytes > byteLimit) {
        updates.push({ id, gap: true });
        continue;
      }
      if (bytes + row.bytes > byteLimit) break;
      bytes += row.bytes;
      const { posting, gap } = await hydrate(
        client,
        scan,
        row,
        digest,
        scan.study?.observe
      );
      if (previous && posting?.leads?.length) {
        const prior = await openObservation(scan, state, id, previous);
        for (const lead of posting.leads) {
          const old = prior.leads?.find(
            (x) => x.occurrence === lead.occurrence && x.rule === lead.rule
          );
          for (const scope of lead.scopes) {
            const decision = old?.decisions?.[scope];
            if (
              decision &&
              decision.revision ===
                sourceRevision(lead, scope, row, state, digest)
            )
              (lead.decisions ??= {})[scope] = decision;
          }
        }
      }
      updates.push({
        id,
        gap,
        posting: posting
          ? await scan.provider.encrypt({
              plaintext: JSON.stringify(posting),
              scope: {
                tenantId: owner,
                objectClass: "recommendation_observation"
              },
              provenance: { rowFamily: "recommendation_observations" },
              ciphertextLocation: "recommendation_observations",
              aad: { owner, event: id, selection, generation: state.generation }
            })
          : undefined
      });
    }
    await client.query(
      `update recommendation_observations o set generation=$2,posting=u.posting,
      retry_at=u.retry,gap=coalesce(u.gap,false)
      from jsonb_to_recordset($3::jsonb) as u(id uuid,posting jsonb,retry timestamptz,gap boolean)
      where o.owner_user_id=$1 and o.event_id=u.id`,
      [owner, state.generation, JSON.stringify(updates)]
    );
    return { phase: "discover" as const, processed: updates.length, bytes };
  });
}

export function eraseRecommendationPilot(
  pool: pg.Pool,
  access: RecommendationPilotAccess
) {
  return transaction(pool, access, async (client) => {
    await client.query(
      "delete from recommendation_pilots where owner_user_id=$1",
      [access.ownerUserId]
    );
  });
}

async function openObservation(
  scan: RecommendationPilotScan,
  state: State,
  eventId: string,
  posting: EncryptedPayloadEnvelope
) {
  if (
    posting.scope.tenantId !== scan.ownerUserId ||
    posting.scope.objectClass !== "recommendation_observation" ||
    posting.aad.owner !== scan.ownerUserId ||
    posting.aad.event !== eventId ||
    posting.aad.selection !== state.selection ||
    posting.aad.generation !== state.generation ||
    posting.provenance.rowFamily !== "recommendation_observations"
  )
    throw new Error("Invalid recommendation envelope");
  return JSON.parse(
    await decryptEnvelopeToUtf8(scan.provider, posting)
  ) as Observation;
}

function sourceRevision(
  lead: ReviewLead,
  scope: string,
  row: Source,
  state: State,
  digest: PreferenceDigest
) {
  return reviewRevision(
    lead,
    scope,
    digest(
      "source",
      row.id,
      row.source_id,
      row.source_hash,
      row.item_hash,
      state.generation
    ),
    digest
  );
}

async function readIndex(
  client: pg.PoolClient,
  scan: RecommendationPilotScan,
  state: State,
  started: number
) {
  const { ownerUserId: owner } = scan;
  const active = new Map<string, Observation>();
  let cursor: string | null = null;
  // Page encrypted index entries separately from source text. Never load
  // an unbounded history or present a truncation as a complete ranking.
  for (;;) {
    const batch: { event_id: string; posting: EncryptedPayloadEnvelope }[] = (
      await client.query<{
        event_id: string;
        posting: EncryptedPayloadEnvelope;
      }>(
        `select event_id,posting from recommendation_observations
            where owner_user_id=$1 and generation=$2 and posting is not null
              and ($3::uuid is null or event_id>$3)
            order by event_id limit $4`,
        [owner, state.generation, cursor, pageSize]
      )
    ).rows;
    for (const { posting, event_id } of batch) {
      if (
        active.size >= preferenceLimits.maxPostings ||
        performance.now() - started > pageDeadlineMs
      )
        return;
      active.set(
        event_id,
        await openObservation(scan, state, event_id, posting)
      );
    }
    if (batch.length < pageSize) break;
    cursor = batch.at(-1)!.event_id;
  }

  return active;
}

// This path cannot register, resume or advance discovery. Only the worker can
// establish a selection. An old receipt never serves as evidence of access.
type PilotAccess = Omit<RecommendationPilotScan, "projectIds">;
export function readRecommendationPilot(
  pool: pg.Pool,
  access: PilotAccess,
  input: RecommendationInput
): Promise<RecommendationResult>;
export function readRecommendationPilot(
  pool: pg.Pool,
  access: PilotAccess,
  input: RuntimeReviewInput
): Promise<RecommendationResult | ReviewPacket>;
export function readRecommendationPilot(
  pool: pg.Pool,
  access: PilotAccess,
  input: RecommendationInput | RuntimeReviewInput
): Promise<RecommendationResult | ReviewPacket> {
  return transaction<RecommendationResult | ReviewPacket>(
    pool,
    access,
    async (client) => {
      const started = performance.now();
      const owner = access.ownerUserId;
      const { projectId } = input;
      const response = { ownerUserId: owner, projectId };
      if (input.action === "review") return { ...response, state: "stale" };
      // Account for dispatched work even if the source or pilot has since gone away.
      if (
        input.action === "settle" &&
        !(await settleReviewUsage(client, owner, input))
      )
        return { ...response, state: "stale" };
      const state = (
        await client.query<State>(
          "select * from recommendation_pilots where owner_user_id=$1",
          [owner]
        )
      ).rows[0];
      if (!state?.preferences) return { ...response, state: "off" };
      const preferences = await openPreferences(
        access.provider,
        owner,
        state.selection,
        state.preferences
      );
      if (!preferences.projects.includes(projectId))
        return { ...response, state: "off" };
      const scan = { ...access, projectIds: preferences.projects };
      const { digest, selection } = await checkScan(client, scan);
      if (state.selection !== selection) return { ...response, state: "off" };
      if (!state.run_id) return { ...response, state: "paused" };
      if (preferences.reviewDetectorVersion !== reviewDetectorVersion)
        return { ...response, state: "pending" };
      if (input.action === "status") return { ...response, state: "available" };
      const now = (
        await client.query<{ at_time: Date }>("select now() at_time")
      ).rows[0]!.at_time;
      const until = scan.study?.until ?? now;
      const from = new Date(until.getTime() - windowMs);
      const coverage = (
        await client.query<{ dirty: boolean; gap: boolean }>(
          `
    select exists(select 1 from recommendation_observations where owner_user_id=$1
      and (generation<>$2 or retry_at<=$3)) or exists(
     select 1 from memory_events me where me.owner_user_id=$1 and me.visibility='personal'
      and me.source_hash like 'projection:%user_turn:%' and coalesce(me.source_event_time,me.captured_at)>=$4
      and coalesce(me.source_event_time,me.captured_at)<$5 and not exists(
       select 1 from recommendation_observations o where o.owner_user_id=$1 and o.event_id=me.id)) dirty,
     exists(select 1 from recommendation_observations where owner_user_id=$1 and gap) gap`,
          [owner, state.generation, now, from, until]
        )
      ).rows[0]!;
      if (!state.seeded || coverage.dirty)
        return { ...response, state: "pending" };
      if (coverage.gap) return { ...response, state: "partial" };
      const index = await readIndex(client, scan, state, started);
      if (!index) return { ...response, state: "partial" };
      const scope = digest("project", projectId);
      const relevant = (s: ActivitySignal | ReviewLead) =>
        s.scopes.includes(scope) &&
        s.at >= from.getTime() &&
        s.at < until.getTime();
      const ids = [...index]
        .filter(
          ([, o]) =>
            (o.activity && relevant(o.activity)) || o.leads?.some(relevant)
        )
        .map(([id]) => id);
      const settings = createSettingsRepository(createDb(client));
      const checked = new Set<string>();
      const sources = new Map<ActivitySignal | ReviewLead, Source>();
      const activity: ActivitySignal[] = [],
        leads: ReviewLead[] = [];
      // Recheck the complete contributing set, including contrary observations.
      // Never publish a subset when a scope, policy or source has changed.
      for (let i = 0; i < ids.length; i += pageSize) {
        const page = ids.slice(i, i + pageSize);
        const rows = await authorizedSources(
          client,
          owner,
          [projectId],
          page,
          from,
          until
        );
        for (const id of page) {
          if (performance.now() - started > pageDeadlineMs)
            return { ...response, state: "partial" };
          const row = rows.get(id),
            entry = index.get(id)!;
          const signals = [
            ...(entry.activity ? [entry.activity] : []),
            ...(entry.leads ?? [])
          ].filter(relevant);
          for (const signal of signals) {
            if (
              !row ||
              !row.bytes ||
              row.bytes > byteLimit ||
              row.occurred_at.getTime() !== signal.at ||
              digest("conversation", row.logical_session_id) !==
                signal.conversation
            )
              return { ...response, state: "pending" };
            if (!checked.has(row.session_id)) {
              const policy = await settings.getEffectiveCapturePolicy(
                { userId: owner },
                { sessionId: row.session_id },
                now.getTime()
              );
              if (
                policy.paused ||
                policy.captureState !== "enabled" ||
                policy.visibility !== "personal"
              )
                return { ...response, state: "pending" };
              checked.add(row.session_id);
            }
            sources.set(signal, row);
            if ("rule" in signal) leads.push(signal);
            else activity.push(signal);
          }
        }
      }
      const local = activityRecommendations(activity, scope, digest);
      const covered = new Set<ReviewRule>();
      for (const { support } of local) {
        const x = support[0]!;
        if (x.choices.includes("redundant")) covered.add("copy");
        if (x.target !== "pull" && x.choices.includes("plain"))
          covered.add("plain");
      }
      const revision = (x: ReviewLead) =>
        sourceRevision(x, scope, sources.get(x)!, state, digest);
      const plan = planPreferenceReview(
        leads,
        scope,
        covered,
        revision,
        digest
      );
      if (
        input.action === "previewReview" ||
        input.action === "claim" ||
        input.action === "settle"
      ) {
        let bytes = 0;
        return handlePreferenceReview(
          client,
          {
            ...response,
            now,
            selection,
            run: state.run_id,
            generation: state.generation,
            plan,
            digest,
            revision,
            inventory: leads.map((x) =>
              digest("entry", revision(x), x.decisions?.[scope]?.vote ?? "")
            ),
            readText: async (x) => {
              const row = sources.get(x)!;
              bytes += row.bytes;
              if (
                bytes > byteLimit ||
                performance.now() - started > pageDeadlineMs
              )
                return;
              const fresh = await hydrate(client, scan, row, digest);
              if (
                fresh.posting?.leads?.some(
                  (y) =>
                    y.occurrence === x.occurrence &&
                    y.wording === x.wording &&
                    y.rule === x.rule
                )
              )
                return fresh.body;
            },
            persist: async (rows) => {
              for (const id of new Set(rows.map((x) => sources.get(x)!.id))) {
                const posting = await scan.provider.encrypt({
                  plaintext: JSON.stringify(index.get(id)),
                  scope: {
                    tenantId: owner,
                    objectClass: "recommendation_observation"
                  },
                  provenance: { rowFamily: "recommendation_observations" },
                  ciphertextLocation: "recommendation_observations",
                  aad: {
                    owner,
                    event: id,
                    selection,
                    generation: state.generation
                  }
                });
                await client.query(
                  "update recommendation_observations set posting=$3 where owner_user_id=$1 and event_id=$2",
                  [owner, id, posting]
                );
              }
            }
          },
          input
        );
      }
      const ranked = [...local, ...plan.cards].slice(0, preferenceLimits.slots);
      const cards = () =>
        ranked.map(({ card, support }) => {
          const saved = preferences.decisions.find(
            (d) => d.id === card.id && d.projectId === projectId
          );
          return {
            ...card,
            version: digest(
              "version",
              state.run_id!,
              state.generation,
              card.version,
              digest(
                "source-revisions",
                ...support.map((signal) => {
                  const row = sources.get(signal)!;
                  return digest(
                    "revision",
                    row.id,
                    row.source_id,
                    row.item_hash,
                    row.source_hash
                  );
                })
              ),
              saved?.expectedVersion ?? "",
              saved?.requestId ?? ""
            ),
            decision: saved?.decision ?? ("new" as const)
          };
        });
      if (input.action === "feed")
        return { ...response, state: "ready", cards: cards() };
      const current = cards().find((c) => c.id === input.id);
      if (!current) return { ...response, state: "stale" };
      if (input.action === "feedback") {
        const receipt = preferences.decisions.find(
          (d) => d.requestId === input.requestId
        );
        if (receipt) {
          if (
            receipt.expectedVersion !== input.version ||
            receipt.id !== input.id ||
            receipt.projectId !== projectId ||
            receipt.decision !== input.decision
          )
            return { ...response, state: "stale" };
          return { ...response, state: "ready", cards: cards() };
        }
        if (current.version !== input.version)
          return { ...response, state: "stale" };
        preferences.decisions = preferences.decisions.filter(
          (d) => d.id !== input.id
        );
        preferences.decisions.push({
          id: current.id,
          title: current.title,
          proposal: current.proposal,
          projectId,
          requestId: input.requestId,
          expectedVersion: input.version,
          decision: input.decision
        });
        const envelope = await protectPreferences(
          access.provider,
          owner,
          selection,
          preferences
        );
        await client.query(
          "update recommendation_pilots set preferences=$2 where owner_user_id=$1",
          [owner, envelope]
        );
        return { ...response, state: "ready", cards: cards() };
      }
      if (current.version !== input.version)
        return { ...response, state: "stale" };
      const support = ranked.find((r) => r.card.id === input.id)!.support;
      const seen = new Set<string>();
      const examples = [];
      for (const signal of support) {
        if (seen.has(signal.conversation)) continue;
        seen.add(signal.conversation);
        const row = sources.get(signal)!;
        const { posting } = await hydrate(client, scan, row, digest);
        if ("rule" in signal) {
          if (
            !posting?.leads?.some(
              (y) =>
                y.rule === signal.rule &&
                y.occurrence === signal.occurrence &&
                y.wording === signal.wording
            )
          )
            return { ...response, state: "stale" };
          examples.push({
            sessionId: row.session_id,
            at: row.occurred_at.toISOString()
          });
          if (examples.length === 3) break;
          continue;
        }
        const fresh = posting?.activity;
        if (
          !fresh ||
          fresh.occurrence !== signal.occurrence ||
          fresh.wording !== signal.wording ||
          fresh.opposed ||
          fresh.target !== signal.target ||
          fresh.choices.join() !== signal.choices.join()
        )
          return { ...response, state: "stale" };
        examples.push({
          sessionId: row.session_id,
          at: row.occurred_at.toISOString()
        });
        if (examples.length === 3) break;
      }
      return {
        ...response,
        state: "evidence",
        id: current.id,
        version: current.version,
        examples
      };
    }
  );
}
