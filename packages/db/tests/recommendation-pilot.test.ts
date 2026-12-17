import { randomUUID, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  openPreferences,
  protectPreferences
} from "../src/recommendation-preferences.js";
import {
  type EncryptedPayloadEnvelope,
  createEnvelopeEncryptionProviderFromEnvironment
} from "@koed-labs/shared";
import { createDbPool, type DbPool } from "../src/connection.js";
import { createMemorySourceRepository } from "../src/repository.js";
import { runDbMigrations } from "../src/migrate.js";
import {
  advanceRecommendationPilot,
  readRecommendationPilot,
  beginRecommendationPilot,
  pauseRecommendationPilot,
  eraseRecommendationPilot
} from "../src/recommendation-pilot-repository.js";
import {
  CURRENT_CONVERSATION_PROJECTION_VERSION,
  conversationSemanticProjectionSourceHash
} from "../src/conversation-semantic-projection.js";
import { upsertEncryptedFieldPayloadWithClient } from "../src/encrypted-payload-repository.js";

// Standalone topology is part of the test. Never change an existing deployment.
const adminUrl = process.env.KOED_PILOT_TEST_DATABASE_URL;
describe.skipIf(!adminUrl)("standalone recommendation pilot", () => {
  const name = "pilot_" + randomBytes(10).toString("hex");
  let admin: DbPool, pool: DbPool;
  const owner = randomUUID(),
    other = randomUUID(),
    projects = [randomUUID(), randomUUID()];
  const provider = createEnvelopeEncryptionProviderFromEnvironment({
    environment: { API_DATA_ENCRYPTION_KEY: randomBytes(32).toString("base64") }
  })!;
  const scan = {
    ownerUserId: owner,
    tokenHash: randomUUID(),
    projectIds: projects,
    indexKey: randomBytes(32),
    provider
  };
  const query = (sql: string, values: unknown[] = []) =>
    pool.query(sql, values);
  beforeAll(async () => {
    admin = createDbPool({ connectionString: adminUrl });
    await admin.query("create database " + name);
    const url = new URL(adminUrl!);
    url.pathname = "/" + name;
    pool = createDbPool({ connectionString: url.toString() });
    await runDbMigrations(pool);
    for (const user of [owner, other])
      await query("insert into users(id,email) values($1,$2)", [
        user,
        user + "@example.test"
      ]);
    await query(
      "insert into api_tokens(owner_user_id,name,token_hash,token_prefix) values($1,'pilot',$2,'test')",
      [owner, scan.tokenHash]
    );
    for (const id of projects)
      await query(
        "insert into personal_named_projects(owner_user_id,project_id,name,head_revision_id) values($1,$2,'sample',gen_random_uuid())",
        [owner, id]
      );
  }, 60000);
  afterAll(async () => {
    await pool?.end();
    if (pool) await admin.query("drop database " + name);
    await admin?.end();
  });
  async function add(text: string, days: number, encrypted = false) {
    const session = randomUUID(),
      logical = randomUUID(),
      id = randomUUID(),
      sourceId = randomUUID(),
      identity = randomUUID(),
      hash = randomUUID();
    const time = new Date(Date.now() - days * 86400000);
    await query(
      "insert into sessions(id,logical_session_id,owner_user_id,source_runtime,capture_method) values($1,$2,$3,'codex','transcript')",
      [session, logical, owner]
    );
    for (const project of projects)
      await query(
        "insert into personal_project_inclusions(owner_user_id,project_id,logical_session_id,head_revision_id) values($1,$2,$3,gen_random_uuid())",
        [owner, project, logical]
      );
    await query(
      `insert into conversation_items(id,owner_user_id,session_id,source_kind,source_adapter_version,source_transport,source_record_type,
    source_sequence,event_time,raw_json,source_hash,idempotency_key,canonical_item_key)
    values($1,$2,$3,'codex','1','file','message',1,$4,'{}',$5,$6,$6)`,
      [sourceId, owner, session, time, hash, identity]
    );
    const projectionVersion = CURRENT_CONVERSATION_PROJECTION_VERSION;
    const sourceHash = conversationSemanticProjectionSourceHash({
      projectionVersion,
      unitType: "user_turn",
      sourceIdentities: [identity],
      sourceHashes: [hash],
      content: text,
      embeddingContent: text,
      lcmContent: text,
      includeInEmbedding: true,
      includeInLcm: true,
      chunkIndex: 0
    });
    const payload = {
      actor: "user",
      content: text,
      metadata: {
        projectionVersion,
        semanticUnitType: "user_turn",
        includeInEmbedding: true,
        includeInLcm: true,
        sourceChunkIndex: 0,
        sourceChunkCount: 1,
        sourceItemCount: 1,
        rawConversationItemIds: [sourceId],
        logicalSourceIds: [identity],
        logicalSourceId: identity,
        embeddingContent: text,
        lcmContent: text,
        semanticItemManifest: [
          {
            sourceIds: [sourceId],
            sourceHash: hash,
            sourceIdentity: identity,
            actor: "user",
            kind: "user_message",
            offsetStart: 0,
            offsetEnd: text.length,
            sourceSequence: 1,
            sourceEventTime: time.toISOString(),
            includeInEmbedding: true,
            includeInLcm: true
          }
        ]
      }
    };
    await query(
      `insert into memory_events(id,owner_user_id,visibility,event_type,capture_method,session_id,source_hash,payload,projection_algorithm_version,projection_policy_revision,source_event_time)
     values($1,$2,'personal','captured','transcript',$3,$4,$5,$6,(select revision from projection_policy_state where id=1),$7)`,
      [
        id,
        owner,
        session,
        sourceHash,
        encrypted ? { contentEncrypted: true } : payload,
        projectionVersion,
        time
      ]
    );
    await query(
      "insert into memory_event_sources(memory_event_id,conversation_item_id,source_role) values($1,$2,'derived_from')",
      [id, sourceId]
    );
    if (encrypted)
      await upsertEncryptedFieldPayloadWithClient(
        pool,
        { userId: owner },
        provider,
        {
          sourceTable: "memory_events",
          sourceId: id,
          sourceColumn: "payload",
          plaintext: payload
        }
      );
    async function reviseEncryptedSource() {
      const revision = randomUUID();
      const next = conversationSemanticProjectionSourceHash({
        projectionVersion,
        unitType: "user_turn",
        sourceIdentities: [identity],
        sourceHashes: [revision],
        content: text,
        embeddingContent: text,
        lcmContent: text,
        includeInEmbedding: true,
        includeInLcm: true,
        chunkIndex: 0
      });
      await query("update conversation_items set source_hash=$2 where id=$1", [
        sourceId,
        revision
      ]);
      await query("update memory_events set source_hash=$2 where id=$1", [
        id,
        next
      ]);
      payload.metadata.semanticItemManifest[0]!.sourceHash = revision;
      await upsertEncryptedFieldPayloadWithClient(
        pool,
        { userId: owner },
        provider,
        {
          sourceTable: "memory_events",
          sourceId: id,
          sourceColumn: "payload",
          plaintext: payload
        }
      );
    }
    return {
      session,
      id,
      sourceId,
      logical,
      sourceHash,
      reviseEncryptedSource
    };
  }
  let runId: string;
  const start = async () => {
    runId = await beginRecommendationPilot(pool, scan);
  };
  const step = () => advanceRecommendationPilot(pool, scan, runId);
  async function drain() {
    for (let page = 0; page < 18; page++) {
      const res = await step();
      if (res.phase === "complete") return res;
      if (res.phase === "partial") throw new Error("Incomplete scan");
    }
    throw new Error("Unbounded scan");
  }
  it("fences authority, resumes, retracts and recovers without retaining prompt text", async () => {
    const texts = [
      "Open a PR",
      "Create the pull request",
      "Submit my PR",
      "Open the pull request"
    ].map((t) => t + " using the orchard checklist");
    const first = await add(texts[0]!, 1, true);
    await add(texts[1]!, 2);
    await add(texts[2]!, 3);
    expect(
      (await query("select * from recommendation_observations")).rowCount
    ).toBe(0);
    await expect(start()).rejects.toThrow("standalone");
    await query(
      "insert into deployment_identities(protocol_deployment_id,locality,profile) values(gen_random_uuid(),'local','local_personal')"
    );
    await expect(
      beginRecommendationPilot(pool, { ...scan, ownerUserId: other })
    ).rejects.toThrow("authorization");
    await expect(
      beginRecommendationPilot(pool, { ...scan, projectIds: [randomUUID()] })
    ).rejects.toThrow("standalone");
    await start();
    expect((await step()).phase).toBe("backfill");
    expect((await drain()).ranked).toHaveLength(0);
    const late = await add(texts[3]!, 70);
    const result = await drain();
    await expect(
      beginRecommendationPilot(pool, { ...scan, projectIds: [projects[0]!] })
    ).rejects.toThrow("scope");
    // Replay after interruption and a failed decrypt, including repeated
    // invalidations coalesced on a single source.
    await query("update memory_events set invalidated_at=now() where id=$1", [
      first.id
    ]);
    expect((await drain()).ranked).toHaveLength(0);
    await query("update memory_events set invalidated_at=null where id=$1", [
      first.id
    ]);
    await query("update memory_events set invalidated_at=null where id=$1", [
      first.id
    ]);
    const badKey = createEnvelopeEncryptionProviderFromEnvironment({
      environment: {
        API_DATA_ENCRYPTION_KEY: randomBytes(32).toString("base64")
      }
    })!;
    await expect(
      advanceRecommendationPilot(pool, { ...scan, provider: badKey }, runId)
    ).rejects.toThrow();
    expect(await drain()).toEqual(result);
    await query(
      "update sessions set metadata=jsonb_build_object('threadKind','subagent') where id=$1",
      [first.session]
    );
    expect((await drain()).requests).toBe(3);
    await query("update sessions set metadata='{}' where id=$1", [
      first.session
    ]);
    expect(await drain()).toEqual(result);
    await query("update memory_events set source_hash='replaced' where id=$1", [
      late.id
    ]);
    const replaced = await drain();
    expect(replaced.requests).toBe(3);
    await query("update memory_events set source_hash=$2 where id=$1", [
      late.id,
      late.sourceHash
    ]);
    expect(await drain()).toEqual(result);
    await pauseRecommendationPilot(pool, scan);
    await expect(step()).rejects.toThrow("Stale");
    const paused = await add("Please continue", 8);
    expect(
      (
        await query(
          "select event_id from recommendation_observations where event_id=$1",
          [paused.id]
        )
      ).rowCount
    ).toBe(0);
    const staleId = runId;
    await start();
    await expect(
      advanceRecommendationPilot(pool, scan, staleId)
    ).rejects.toThrow("Stale");
    expect(await drain()).toEqual(result);
    await eraseRecommendationPilot(pool, scan);
    await expect(step()).rejects.toThrow("Stale");
    await start();
    expect(await drain()).toEqual(result);
    expect(result.requests).toBe(4);
    expect(result.ranked.map((m) => m.conversations)).toEqual([4]);
    expect(
      JSON.stringify(
        (await query("select * from recommendation_observations")).rows
      )
    ).not.toContain("orchard");
    const repo = createMemorySourceRepository(pool, {
      envelopeEncryptionProvider: provider
    });
    const exported = JSON.stringify(
      await repo.exportMemoryRecords({ userId: owner })
    );
    expect(exported).not.toContain(result.ranked[0]!.key);
    expect(exported).not.toContain("recommendation_observations");
    expect(
      JSON.stringify(await repo.exportMemoryRecords({ userId: other }))
    ).not.toContain("orchard");
    const decrypt = vi.spyOn(provider, "decrypt");
    expect(await step()).toEqual(result);
    expect(
      decrypt.mock.calls.every(
        ([envelope]) =>
          envelope.provenance.rowFamily === "recommendation_observations"
      )
    ).toBe(true);
    decrypt.mockClear();
    await query(
      "insert into capture_policies(owner_user_id,target_type,pause_until) values($1,'global',now()+interval '1 hour')",
      [owner]
    );
    expect((await drain()).requests).toBe(0);
    expect(decrypt).not.toHaveBeenCalled();
    await query("delete from capture_policies where owner_user_id=$1", [owner]);
    expect(await drain()).toEqual(result);
    await query(
      "update personal_project_inclusions set removed_at=now() where owner_user_id=$1 and logical_session_id=$2 and project_id=$3",
      [owner, first.logical, projects[0]]
    );
    const narrowed = await drain();
    expect(narrowed.ranked).toHaveLength(1);
    expect(narrowed.requests).toBe(4);
    await query(
      "update conversation_items set memory_excluded_at=now() where id=$1",
      [first.sourceId]
    );
    expect((await drain()).ranked).toHaveLength(0);
    await query(
      "update conversation_items set memory_excluded_at=null where id=$1",
      [first.sourceId]
    );
    expect((await drain()).ranked).toHaveLength(1);
    await query(
      "update memory_events set source_event_time=now()-interval '91 days' where id=$1",
      [late.id]
    );
    expect((await drain()).requests).toBe(3);
    await query("delete from memory_events where id=$1", [first.id]);
    expect(
      (
        await query(
          "select * from recommendation_observations where event_id=$1",
          [first.id]
        )
      ).rowCount
    ).toBe(0);
    expect((await drain()).requests).toBe(2);
    const retracted = await drain();
    await eraseRecommendationPilot(pool, scan);
    await start();
    expect(await drain()).toEqual(retracted);
    await query("update deployment_identities set profile='private_vps'");
    await expect(step()).rejects.toThrow("standalone");
    await expect(
      eraseRecommendationPilot(pool, { ...scan, ownerUserId: other })
    ).rejects.toThrow("authorization");
    await eraseRecommendationPilot(pool, scan);
    expect(
      (await query("select * from recommendation_observations")).rowCount
    ).toBe(0);
  }, 60000);
  it("pins evidence and reversible encrypted feedback to the owner and Project", async () => {
    await query("update deployment_identities set profile='local_personal'");
    await query(
      "insert into deployment_identities(protocol_deployment_id,locality,profile) select gen_random_uuid(),'local','local_personal' where not exists(select 1 from deployment_identities)"
    );
    await eraseRecommendationPilot(pool, scan);
    const projectId = projects[0]!;
    const feed = (id = projectId) =>
      readRecommendationPilot(pool, scan, { projectId: id, action: "feed" });
    expect((await feed()).state).toBe("off");
    const sources = [];
    for (const [i, verb] of [
      "Draft",
      "Prepare",
      "Write",
      "Produce"
    ].entries()) {
      sources.push(
        await add(
          verb + " the report in plain English using bullet points.",
          i + 1,
          true
        )
      );
    }
    await start();
    expect((await feed()).state).toBe("pending");
    expect((await drain()).suggestions).toBe(1);
    expect((await feed(randomUUID())).state).toBe("off");
    await expect(
      readRecommendationPilot(
        pool,
        { ...scan, ownerUserId: other },
        { projectId, action: "feed" }
      )
    ).rejects.toThrow("authorization");
    const initial = await feed();
    if (initial.state !== "ready") throw new Error("No feed");
    const card = initial.cards[0]!;
    expect(card.conversations).toBe(4);
    const pinned = { id: card.id, version: card.version, projectId };
    const evidence = await readRecommendationPilot(pool, scan, {
      ...pinned,
      action: "evidence"
    });
    if (evidence.state !== "evidence") throw new Error("No evidence");
    expect(new Set(evidence.examples.map((e) => e.sessionId)).size).toBe(3);
    expect(JSON.stringify(evidence)).not.toContain("Draft");
    const save = {
      ...pinned,
      action: "feedback",
      decision: "saved",
      requestId: randomUUID()
    } as const;
    const saved = await readRecommendationPilot(pool, scan, save);
    if (saved.state !== "ready") throw new Error("Save failed");
    expect(saved.cards[0]?.decision).toBe("saved");
    expect(await readRecommendationPilot(pool, scan, save)).toEqual(saved);
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          ...save,
          decision: "hidden"
        })
      ).state
    ).toBe("stale");
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          ...pinned,
          action: "evidence"
        })
      ).state
    ).toBe("stale");
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          ...pinned,
          action: "evidence",
          projectId: projects[1]!
        })
      ).state
    ).toBe("stale");
    const repo = createMemorySourceRepository(pool, {
      envelopeEncryptionProvider: provider
    });
    expect(
      (await repo.exportMemoryRecords({ userId: owner }))
        .recommendationDecisions
    ).toEqual([
      {
        projectId,
        title: card.title,
        proposal: card.proposal,
        decision: "saved"
      }
    ]);
    expect(
      (await repo.exportMemoryRecords({ userId: other }))
        .recommendationDecisions
    ).toBeUndefined();
    const stored = JSON.stringify(
      (await query("select preferences from recommendation_pilots")).rows
    );
    for (const value of [
      projectId,
      card.title,
      card.proposal,
      card.id,
      save.requestId
    ])
      expect(stored).not.toContain(value);
    await start();
    await drain();
    const again = await feed();
    if (again.state !== "ready") throw new Error("Missing feed");
    expect(again.cards[0]?.decision).toBe("saved");
    const hidden = await readRecommendationPilot(pool, scan, {
      ...save,
      version: again.cards[0]!.version,
      requestId: randomUUID(),
      decision: "hidden"
    });
    if (hidden.state !== "ready") throw new Error("Hide failed");
    expect(hidden.cards[0]?.decision).toBe("hidden");
    expect(
      await readRecommendationPilot(pool, scan, {
        ...save,
        version: hidden.cards[0]!.version,
        requestId: randomUUID(),
        decision: "new"
      })
    ).toMatchObject({ state: "ready", cards: [{ decision: "new" }] });
    expect((await readRecommendationPilot(pool, scan, save)).state).toBe(
      "stale"
    );
    const beforeRevision = await feed();
    if (beforeRevision.state !== "ready")
      throw new Error("Missing original card");
    await sources[0]!.reviseEncryptedSource();
    expect((await feed()).state).toBe("pending");
    await drain();
    const revised = await feed();
    if (revised.state !== "ready") throw new Error("Missing revised card");
    expect(revised.cards[0]?.id).toBe(beforeRevision.cards[0]?.id);
    expect(revised.cards[0]?.version).not.toBe(
      beforeRevision.cards[0]?.version
    );
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          ...save,
          requestId: randomUUID(),
          version: beforeRevision.cards[0]!.version
        })
      ).state
    ).toBe("stale");
    await query("update sessions set thread_source='subagent' where id=$1", [
      sources[0]!.session
    ]);
    expect((await feed()).state).toBe("pending");
    await drain();
    expect(await feed()).toMatchObject({ state: "ready", cards: [] });
    await pauseRecommendationPilot(pool, scan);
    expect((await feed()).state).toBe("paused");
    await eraseRecommendationPilot(pool, scan);
    expect((await feed()).state).toBe("off");
    expect(
      (await repo.exportMemoryRecords({ userId: owner }))
        .recommendationDecisions
    ).toBeUndefined();
  }, 60000);
  it("restricts study sampling to filtered, authorised examples in the frozen window", async () => {
    await eraseRecommendationPilot(pool, scan);
    const samples: string[] = [];
    const study = {
      ...scan,
      study: {
        until: new Date(Date.now() - 10 * 86400000),
        observe: (example: { text: string }) => samples.push(example.text)
      }
    };
    const fixtures = await Promise.all([
      add(
        "Write the orchard report using [plain English](/private/sketch).",
        12,
        true
      ),
      add(
        "Write the orchard report in plain English for a@private.test.",
        13,
        true
      ),
      add("Write the recent orchard report in plain English.", 1, true),
      add("Write the older orchard report in plain English.", 102, true)
    ]);
    const id = await beginRecommendationPilot(pool, study);
    await expect(
      advanceRecommendationPilot(pool, { ...study, ownerUserId: other }, id)
    ).rejects.toThrow("authorization");
    expect(samples).toHaveLength(0);
    for (let n = 0; n < 20; n++) {
      const result = await advanceRecommendationPilot(pool, study, id);
      if (result.phase === "complete") break;
    }
    expect(samples.filter((text) => text.includes("orchard report"))).toEqual([
      "Write the orchard report using plain English."
    ]);
    const count = samples.length;
    expect(await advanceRecommendationPilot(pool, study, id)).toMatchObject({
      phase: "complete",
      processed: 0
    });
    expect(
      (
        await readRecommendationPilot(pool, study, {
          action: "feed",
          projectId: projects[0]!
        })
      ).state
    ).toBe("ready");
    expect(samples).toHaveLength(count);
    await eraseRecommendationPilot(pool, scan);
    for (const x of fixtures)
      await query("delete from memory_events where id=$1", [x.id]);
  }, 60000);
  it("reserves once, binds review to live evidence and accounts across Projects and erasure", async () => {
    await eraseRecommendationPilot(pool, scan);
    const projectId = projects[0]!;
    const examples = await Promise.all(
      ["fix", "issue", "stage", "change"].map((unit, i) =>
        add(
          "Please make one commit per " + unit + " when practical.",
          i + 2,
          true
        )
      )
    );
    await start();
    await drain();
    const preview = () =>
      readRecommendationPilot(pool, scan, {
        action: "previewReview",
        projectId
      });
    const getClaim = async () => {
      const p = await preview();
      if (p.state !== "preview") throw new Error(p.state);
      expect(p.reason).toBe("ready");
      expect(p.groups).toContain("Separate commits");
      expect(JSON.stringify(p)).not.toContain("when practical");
      return {
        action: "claim" as const,
        projectId,
        fence: p.fence,
        expiresAt: p.expiresAt
      };
    };
    const claim = await getClaim();
    expect(
      await readRecommendationPilot(pool, scan, {
        ...claim,
        projectId: projects[1]!
      })
    ).toMatchObject({ state: "stale" });
    await query(
      "update api_tokens set revoked_at=now() where owner_user_id=$1",
      [owner]
    );
    await expect(readRecommendationPilot(pool, scan, claim)).rejects.toThrow(
      "authorization"
    );
    expect((await query("select * from recommendation_usage")).rowCount).toBe(
      0
    );
    await query(
      "update api_tokens set revoked_at=null where owner_user_id=$1",
      [owner]
    );
    const packet = await readRecommendationPilot(pool, scan, claim);
    if (packet.state !== "packet") throw new Error(packet.state);
    expect(packet.prompt).not.toContain(projectId);
    expect(packet.prompt).toContain("when practical");
    expect((await readRecommendationPilot(pool, scan, claim)).state).toBe(
      "stale"
    );
    expect(await preview()).toMatchObject({
      reason: "pending",
      callsLeft: 4,
      tokensLeft: 20000
    });
    const settlement = {
      ...claim,
      action: "settle" as const,
      tokens: 6100,
      votes: Array.from({ length: packet.count }, () => "support" as const)
    };
    expect(await readRecommendationPilot(pool, scan, settlement)).toMatchObject(
      { state: "receipt", accepted: true }
    );
    expect((await readRecommendationPilot(pool, scan, settlement)).state).toBe(
      "stale"
    );
    expect(await preview()).toMatchObject({
      reason: "empty",
      cached: packet.count,
      tokensLeft: 33900
    });
    const feed = await readRecommendationPilot(pool, scan, {
      action: "feed",
      projectId
    });
    if (feed.state !== "ready") throw new Error(feed.state);
    const card = feed.cards.find((x) => x.title === "Separate commits")!;
    expect(card).toMatchObject({ reviewed: true, conversations: 4 });
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          action: "evidence",
          projectId,
          id: card.id,
          version: card.version
        })
      ).state
    ).toBe("evidence");
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          action: "feedback",
          projectId,
          id: card.id,
          version: card.version,
          requestId: randomUUID(),
          decision: "hidden"
        })
      ).state
    ).toBe("ready");
    // Simulate the original encrypted pilot, where the leading slash made
    // this event ineligible. Rebuilding must not charge again for the others.
    const goal = await add(
      "/goal Work through tickets.md and only run tests when necessary.",
      5,
      true
    );
    await drain();
    const legacy = (
      await pool.query<{
        selection: string;
        preferences: EncryptedPayloadEnvelope;
      }>(
        "select selection,preferences from recommendation_pilots where owner_user_id=$1",
        [owner]
      )
    ).rows[0]!;
    const previous = await openPreferences(
      provider,
      owner,
      legacy.selection,
      legacy.preferences
    );
    delete previous.reviewDetectorVersion;
    await query(
      "update recommendation_pilots set preferences=$2 where owner_user_id=$1",
      [
        owner,
        await protectPreferences(provider, owner, legacy.selection, previous)
      ]
    );
    await query(
      "update recommendation_observations set posting=null where event_id=$1",
      [goal.id]
    );
    expect((await preview()).state).toBe("pending");
    await start();
    expect((await preview()).state).toBe("pending");
    await drain();
    expect(await preview()).toMatchObject({
      reason: "empty",
      cached: packet.count,
      tokensLeft: 33900
    });
    const upgraded = await readRecommendationPilot(pool, scan, {
      action: "feed",
      projectId
    });
    if (upgraded.state !== "ready") throw new Error(upgraded.state);
    expect(upgraded.cards.find((x) => x.id === card.id)?.decision).toBe(
      "hidden"
    );
    const rebuilt = await query(
      "select posting is not null as present from recommendation_observations where event_id=$1",
      [goal.id]
    );
    expect(rebuilt.rows).toEqual([{ present: true }]);
    await start();
    expect(await step()).toMatchObject({ phase: "complete", processed: 0 });
    const contrary = await add("Please combine everything into one commit.", 1);
    await drain();
    const changed = await getClaim();
    const next = await readRecommendationPilot(pool, scan, changed);
    expect(next).toMatchObject({ state: "packet", count: 1 });
    await query(
      "update api_tokens set revoked_at=now() where owner_user_id=$1",
      [owner]
    );
    await expect(
      readRecommendationPilot(pool, scan, {
        ...changed,
        action: "settle",
        tokens: 5555,
        votes: ["oppose"]
      })
    ).rejects.toThrow("authorization");
    await query(
      "update api_tokens set revoked_at=null where owner_user_id=$1",
      [owner]
    );
    expect(await preview()).toMatchObject({
      reason: "pending",
      tokensLeft: 13900
    });
    await query("delete from memory_events where id=$1", [contrary.id]);
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          ...changed,
          action: "settle",
          tokens: 5555,
          votes: ["oppose"]
        })
      ).state
    ).not.toBe("receipt");
    await drain();
    expect(await preview()).toMatchObject({
      reason: "empty",
      tokensLeft: 28345
    });
    await eraseRecommendationPilot(pool, scan);
    await start();
    await drain();
    expect(await preview()).toMatchObject({
      reason: "ready",
      callsLeft: 3,
      tokensLeft: 28345,
      cached: 0
    });
    const pending = await getClaim();
    await query(
      "insert into recommendation_usage(owner_user_id,attempt,settled,tokens) values($1,'sample',true,10000)",
      [owner]
    );
    expect(await preview()).toMatchObject({
      reason: "budget",
      tokensLeft: 18345
    });
    expect((await readRecommendationPilot(pool, scan, pending)).state).toBe(
      "stale"
    );
    await query(
      "update recommendation_usage set started=now()-interval '31 days' where attempt='sample'"
    );
    const retry = await getClaim();
    await readRecommendationPilot(pool, scan, retry);
    // Simulate a runtime disappearing after a successful claim. The worker
    // can restart but must never reissue the attempt or refund it silently.
    await query(
      "update recommendation_usage set started=now()-interval '4 minutes' where attempt=$1",
      [retry.fence]
    );
    await start();
    await drain();
    const interrupted = await preview();
    if (interrupted.state !== "preview") throw new Error(interrupted.state);
    expect(interrupted).toMatchObject({ reason: "unknown", tokensLeft: 8345 });
    expect(
      (
        await readRecommendationPilot(pool, scan, {
          action: "claim",
          projectId,
          expiresAt: interrupted.expiresAt,
          fence: interrupted.fence
        })
      ).state
    ).toBe("stale");
    await readRecommendationPilot(pool, scan, {
      ...retry,
      action: "settle",
      tokens: null,
      votes: null
    });
    expect(await preview()).toMatchObject({
      reason: "unknown",
      tokensLeft: 8345
    });
    await eraseRecommendationPilot(pool, scan);
    for (const x of [...examples, goal])
      await query("delete from memory_events where id=$1", [x.id]);
  }, 60000);
  it("drains bounded keyset pages after restart, reconciles a missed insert and rejects stale authority", async () => {
    await query("update deployment_identities set profile='local_personal'");
    await query(
      "insert into deployment_identities(protocol_deployment_id,locality,profile) select gen_random_uuid(),'local','local_personal' where not exists(select 1 from deployment_identities)"
    );
    await add("Write the announcement using the local format", 15);
    await eraseRecommendationPilot(pool, scan);
    await query(
      `insert into memory_events(owner_user_id,visibility,event_type,capture_method,source_hash)
    select $1,'personal','captured','transcript','projection:user_turn:'||gen_random_uuid()::text
    from generate_series(1,105)`,
      [owner]
    );
    await start();
    expect(await step()).toEqual({ phase: "backfill", processed: 100 });
    const fresh = createDbPool({
      connectionString: (() => {
        const url = new URL(adminUrl!);
        url.pathname = "/" + name;
        return url.toString();
      })()
    });
    try {
      const page = await advanceRecommendationPilot(fresh, scan, runId);
      expect(page.phase).toBe("backfill");
      expect(page.processed).toBeLessThan(100);
    } finally {
      await fresh.end();
    }
    const first = await step();
    expect(first.phase).toBe("discover");
    expect(first.processed).toBeLessThanOrEqual(100);
    const baseline = await drain();
    await query(
      "delete from recommendation_observations where event_id in (select event_id from recommendation_observations where owner_user_id=$1 and posting is not null limit 1)",
      [owner]
    );
    expect(await step()).toEqual({ phase: "reconcile", processed: 1 });
    expect(await drain()).toEqual(baseline);
    const oversized = await add(
      "Write the announcement using the local format",
      20
    );
    await query(
      "update memory_events set payload=jsonb_build_object('content',repeat('x',1048577)) where id=$1",
      [oversized.id]
    );
    expect(await step()).toMatchObject({ phase: "discover", bytes: 0 });
    expect(await step()).toMatchObject({ phase: "partial", gaps: 1 });
    await query("delete from memory_events where id=$1", [oversized.id]);
    expect(await drain()).toEqual(baseline);

    const holding = await pool.connect();
    try {
      await holding.query("begin");
      await holding.query(
        "select pg_advisory_xact_lock(hashtextextended($1,0))",
        ["recommendations:" + owner]
      );
      await expect(step()).rejects.toThrow("busy");
    } finally {
      await holding.query("rollback");
      holding.release();
    }
    expect(await drain()).toEqual(baseline);
    await query(
      "update api_tokens set revoked_at=now() where owner_user_id=$1",
      [owner]
    );
    await expect(step()).rejects.toThrow("authorization");
  }, 60000);
});
