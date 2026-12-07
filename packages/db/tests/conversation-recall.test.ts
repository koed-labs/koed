import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi
} from "vitest";
import {
  createLocalTestKeyEnvelopeEncryptionProvider,
  embeddingQueueJobId,
  memoryEmbedQueueName
} from "@koed-labs/shared";
import {
  personalDesktopConversationRecallDataSchema,
  type PersonalDesktopConversationRecallInput
} from "@koed-labs/shared/personal-desktop";
import { currentEmbeddingConfig } from "../src/embedding-coverage.js";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "../src/index.js";

describe.skipIf(!process.env.DATABASE_URL)(
  "Personal Conversation Recall",
  () => {
    const pool = createDbPool({ connectionString: process.env.DATABASE_URL });
    const encryption = createLocalTestKeyEnvelopeEncryptionProvider(
      Buffer.alloc(32, 81).toString("base64")
    );
    const repo = createMemorySourceRepository(pool, {
      envelopeEncryptionProvider: encryption
    });
    const embedding = currentEmbeddingConfig();
    const timestamp = (minute: number) =>
      new Date(Date.UTC(2026, 10, 30, 12, minute)).toISOString();

    beforeAll(async () => runDbMigrations(pool), 120_000);
    afterAll(async () => pool.end());
    afterEach(() => vi.unstubAllGlobals());

    it("uses exact current source links, deduplicates coverage, and attributes only the recorded caller", async () => {
      const owner = {
        userId: (
          await repo.createUser({ email: `${randomUUID()}@example.test` })
        ).id
      };
      const otherOwner = {
        userId: (
          await repo.createUser({ email: `${randomUUID()}@example.test` })
        ).id
      };
      const makeSession = async (actor: typeof owner) =>
        (
          await repo.createCapturedSession(actor, {
            externalSessionId: randomUUID(),
            sourceRuntime: "codex",
            captureMethod: "transcript"
          })
        ).id;
      const [sessionId, anotherSessionId, foreignSessionId] = await Promise.all(
        [makeSession(owner), makeSession(owner), makeSession(otherOwner)]
      );
      const covered = randomUUID();
      const coveredBySummary = randomUUID();
      // UUID order is opposite source order for these tied captures.
      const tiedIds: [string, string] = [randomUUID(), randomUUID()];
      tiedIds.sort();
      const [newest, previous] = tiedIds;
      await pool.query(
        `insert into messages
        (id,session_id,owner_user_id,role,content,source_runtime,capture_method,captured_at,presentation_mode,transcript_item_id)
        values
        ($1,$2,$3,'user','First captured message','codex','transcript',$4,'expanded','1'),
        ($5,$2,$3,'assistant','Latest captured message','codex','transcript',$6,'expanded','4'),
        ($7,$2,$3,'assistant','Covered by a summary','codex','transcript',$8,'expanded','2'),
        ($10,$2,$3,'assistant','Previous captured message','codex','transcript',$6,'expanded','3'),
        (gen_random_uuid(),$2,$3,'system','System context','codex','transcript',$9,'collapsed','5')`,
        [
          covered,
          sessionId,
          owner.userId,
          timestamp(0),
          newest,
          timestamp(9),
          coveredBySummary,
          timestamp(6),
          timestamp(10),
          previous
        ]
      );
      const unrelatedMessage = randomUUID();
      const foreignMessage = randomUUID();
      await pool.query(
        `insert into messages
          (id,session_id,owner_user_id,role,content,source_runtime,capture_method)
          values ($1,$2,$3,'user','Unrelated message','codex','transcript'),
            ($4,$5,$6,'user','Foreign message','codex','transcript')`,
        [
          unrelatedMessage,
          anotherSessionId,
          owner.userId,
          foreignMessage,
          foreignSessionId,
          otherOwner.userId
        ]
      );
      const createEvent = async (
        messageId: string | null,
        time: string,
        body: string
      ) => {
        const id = randomUUID();
        await pool.query(
          `insert into memory_events
         (id,owner_user_id,visibility,event_type,capture_method,session_id,message_id,payload,captured_at)
         values ($1,$2,'personal','captured','transcript',$3,$4,jsonb_build_object('actor','user','content',$5::text),$6)`,
          [id, owner.userId, sessionId, messageId, body, time]
        );
        return id;
      };
      const first = await createEvent(
        covered,
        timestamp(0),
        "First Memory Event"
      );
      const later = await createEvent(null, timestamp(6), "Later Memory Event");
      const sourceKey = randomUUID();
      await pool.query(
        `update messages set idempotency_key='message:' || $2 where id=$1`,
        [coveredBySummary, sourceKey]
      );
      await pool.query(
        `with raw as (
          insert into conversation_items (owner_user_id,session_id,source_kind,
            source_adapter_version,source_transport,source_record_type,
            raw_json,source_hash,idempotency_key,canonical_item_key,projection_status)
          values ($1,$2,'codex','codex-transcript-v1','transcript','event_msg',
            '{}',$3,$3,$3,'projected') returning id
          ), linked as (
            insert into memory_event_sources (memory_event_id,conversation_item_id,source_role)
              select $4,id,'derived_from' from raw returning conversation_item_id
          )
          update memory_events set payload=payload || jsonb_build_object('metadata',
            jsonb_build_object('semanticItemManifest',jsonb_build_array(jsonb_build_object(
              'sourceIds',jsonb_build_array(linked.conversation_item_id),
              'includeInEmbedding',false,'includeInLcm',true))))
          from linked where memory_events.id=$4`,
        [owner.userId, sessionId, sourceKey, later]
      );
      const toolId = randomUUID();
      const callId = randomUUID();
      await pool.query(
        `insert into tool_events
          (id,session_id,owner_user_id,visibility,tool_name,source_runtime,capture_method,idempotency_key)
          values ($1,$2,$3,'personal','read_file','codex','transcript',$4)`,
        [
          toolId,
          sessionId,
          owner.userId,
          `tool:tool-call:${sessionId}:${callId}`
        ]
      );
      const toolSourceKey = randomUUID();
      await pool.query(
        `with raw as (
          insert into conversation_items (owner_user_id,session_id,source_kind,
            source_adapter_version,source_transport,source_record_type,
            raw_json,source_hash,idempotency_key,canonical_item_key,projection_status,metadata)
          values ($1,$2,'codex','codex-transcript-v1','transcript','event_msg',
            '{}',$3,$3,$3,'projected',jsonb_build_object('toolCallId',$5::text)) returning id
        ), linked as (
          insert into memory_event_sources (memory_event_id,conversation_item_id,source_order,source_role)
            select $4,id,1,'derived_from' from raw returning conversation_item_id
        )
        update memory_events set payload=jsonb_set(payload,'{metadata,semanticItemManifest}',
          (payload#>'{metadata,semanticItemManifest}') || jsonb_build_array(jsonb_build_object(
            'sourceIds',jsonb_build_array(linked.conversation_item_id),
            'includeInEmbedding',true,'includeInLcm',true)))
        from linked where memory_events.id=$4`,
        [owner.userId, sessionId, toolSourceKey, later, callId]
      );
      const summary = randomUUID(),
        placeholder = randomUUID();
      await pool.query(
        `insert into memory_nodes
        (id,owner_user_id,session_id,visibility,kind,summary_text,capture_method,
          source_span_start,source_span_end,summary_model,source_event_count,
          summary_structured_json,summary_structured_schema_version)
        values
        ($1,$2,$3,'personal','leaf','Synthesized summary','api',$4,$5,'test',2,
          '{"schema_version":"lcm-semantic-summary-v1","summary_text":"Synthesized summary","title":"Decision","lexical_anchors":[]}',
          'lcm-semantic-summary-v1'),
        ($6,$2,$3,'personal','leaf','Pending source outline','api',$5,$5,null,1,null,null)`,
        [
          summary,
          owner.userId,
          sessionId,
          timestamp(0),
          timestamp(6),
          placeholder
        ]
      );
      await pool.query(
        `insert into memory_node_sources (memory_node_id,memory_event_id,source_order)
        values ($1,$2,0),($1,$3,1),($4,$3,0)`,
        [summary, first, later, placeholder]
      );
      const addEmbedding = async (
        source: "memory_event_id" | "memory_node_id" | "message_id",
        id: string
      ) => {
        const nodeReference = source === "memory_node_id";
        const vector = `[${Array.from({ length: embedding.dimensions }, (_, index) => (index === 0 ? 1 : 0)).join(",")}]`;
        await pool.query(
          `with inserted as (
          insert into memory_embeddings (${source},owner_user_id,visibility,embedding_model,
            embedding_dimensions,embedding_version,source_hash,embedding_source_content_hash,embedding_input_hash)
          values ($1,$2,'personal',$3,$4,$5,
            ${nodeReference ? `(select encode(digest(coalesce(source_hash,id::text) || ':lcm-summary-embedding-anchors-v1:' || summary_embedding_revision::text,'sha256'),'hex') from memory_nodes where id=$1)` : "$1::uuid::text"},
            'hash','hash') returning id
        ) insert into ${embedding.table} (memory_embedding_id,embedding) select id,$6::vector from inserted`,
          [
            id,
            owner.userId,
            embedding.model,
            embedding.dimensions,
            embedding.version,
            vector
          ]
        );
      };
      await addEmbedding("memory_event_id", first);
      await addEmbedding("memory_node_id", summary);
      await addEmbedding("memory_node_id", placeholder);

      const project = await repo.createNamedPersonalProject(owner, {
        name: "Recall fixture"
      });
      const question = await repo.createFinalMemoryQuestion(owner, {
        idempotencyKey: randomUUID(),
        query: "What was the decision?",
        searchDomain: "project",
        personalSelection: {
          version: 1,
          ownerUserId: owner.userId,
          target: {
            kind: "projects",
            projects: [
              { projectId: project.projectId, ownerUserId: owner.userId }
            ],
            callerSessionId: sessionId
          },
          callerRepositoryContext: null
        },
        status: "answered",
        answerMarkdown: "Recorded answer"
      });
      // Historical encrypted selections survive without a repaired scope index.
      await pool.query(
        `update memory_questions set recall_scope=null where id=$1`,
        [question.id]
      );
      await repo.createFinalMemoryQuestion(owner, {
        idempotencyKey: randomUUID(),
        query: "A question that searched this Conversation",
        searchDomain: "session",
        sessionId,
        status: "answered",
        answerMarkdown: "Recorded answer"
      });

      const read = (
        sessionIds: string[],
        includeTimeline = false,
        healthy = true,
        transcriptIds?: string[]
      ) => {
        vi.stubGlobal("fetch", async () =>
          Response.json(
            {
              model: embedding.model,
              dimensions: embedding.dimensions
            },
            { status: healthy ? 200 : 503 }
          )
        );
        return repo
          .getConversationRecall(owner, {
            sessionIds,
            includeTimeline,
            transcriptIds
          })
          .then((value) =>
            personalDesktopConversationRecallDataSchema.parse(value)
          );
      };
      const timeline = await read([sessionId], true);
      expect(timeline.indexAvailable).toBe(true);
      expect(timeline.conversations).toHaveLength(1);
      const record = timeline.conversations[0]!;
      expect(record.transcriptCoverage).toBeUndefined();
      expect(record).toMatchObject({
        sessionId,
        captureCount: 4,
        searchableCaptureCount: 2,
        lcmCaptureCount: 2,
        latestCapture: { id: newest, text: "Latest captured message" },
        latestSearchableAt: timestamp(6),
        memoryEvents: [
          {
            id: later,
            searchable: false,
            transcriptIds: [coveredBySummary, toolId].sort()
          },
          { id: first, searchable: true, transcriptIds: [covered] }
        ],
        lcmSummaries: [
          {
            id: summary,
            searchable: true,
            transcriptIds: [covered, coveredBySummary, toolId].sort(),
            memoryEventIds: [first, later].sort()
          }
        ],
        memoryQuestions: [{ id: question.id, text: "What was the decision?" }]
      });

      const railIds = [
        newest,
        covered,
        coveredBySummary,
        unrelatedMessage,
        foreignMessage,
        toolId,
        covered
      ];
      const withCoverage = await read([sessionId], true, true, railIds);
      expect(withCoverage.conversations[0]?.transcriptCoverage).toEqual([
        { id: newest, searchable: false },
        { id: covered, searchable: true },
        { id: coveredBySummary, searchable: true }
      ]);
      expect(
        (await read([foreignSessionId], true, true, [foreignMessage]))
          .conversations
      ).toEqual([]);

      const batch = await read([sessionId, anotherSessionId, foreignSessionId]);
      expect(
        batch.conversations.map(({ sessionId }) => sessionId).sort()
      ).toEqual([sessionId, anotherSessionId].sort());
      expect(
        batch.conversations.find((row) => row.sessionId === anotherSessionId)
          ?.memoryQuestions
      ).toEqual([]);
      expect(
        batch.conversations
          .find((row) => row.sessionId === sessionId)
          ?.memoryEvents.map(({ id }) => id)
      ).toEqual([first]);
      const offline = await read([sessionId], false, false, railIds);
      expect(offline.conversations[0]?.transcriptCoverage).toBeUndefined();
      expect(offline).toMatchObject({
        indexAvailable: false,
        conversations: [
          {
            captureCount: 4,
            searchableCaptureCount: 0,
            latestSearchableAt: null
          }
        ]
      });
      await pool.query(
        `update memory_nodes set summary_embedding_revision=gen_random_uuid() where id=$1`,
        [summary]
      );
      const stale = await read([sessionId], true);
      expect(stale.conversations[0]).toMatchObject({
        searchableCaptureCount: 1,
        lcmCaptureCount: 0,
        latestSearchableAt: timestamp(0),
        lcmSummaries: [{ id: summary, searchable: false }]
      });
      await addEmbedding("memory_event_id", later);
      const restrictedSource = await read([sessionId], true, true, railIds);
      expect(restrictedSource.conversations[0]).toMatchObject({
        searchableCaptureCount: 1,
        transcriptCoverage: [
          { id: newest, searchable: false },
          { id: covered, searchable: true },
          { id: coveredBySummary, searchable: false }
        ],
        memoryEvents: [{ id: later, searchable: true }, { id: first }]
      });

      const awaitingDispatch = await createEvent(
        newest,
        timestamp(9),
        "Waiting for dispatch"
      );
      await pool.query(
        `insert into conversation_projection_processing_outbox
          (event_id,owner_user_id,visibility,work_class,include_in_embedding,include_in_lcm)
          values ($1,$2,'personal','live_capture_projection',true,false)`,
        [awaitingDispatch, owner.userId]
      );
      const readPending = async () =>
        (await read([sessionId], false, true, [covered])).conversations[0]
          ?.pendingRecall;
      expect(await readPending()).toEqual({ count: 1, position: "recent" });
      expect(
        (await read([sessionId])).conversations[0]?.pendingRecall
      ).toBeUndefined();

      await pool.query(`update messages set captured_at=$2 where id=$1`, [
        newest,
        timestamp(-1)
      ]);
      expect(await readPending()).toEqual({ count: 1, position: "earlier" });

      const queued = await createEvent(
        previous,
        timestamp(9),
        "Waiting for embedding"
      );
      const standardKey = embeddingQueueJobId(
        "fixture-model",
        "memory_event",
        queued
      );
      const projectionKey = `projection-embed-${queued}`;
      const queueEvent = (key: string, status: "pending" | "active") =>
        pool.query(
          `insert into local_work_queue(queue_name,job_name,job_key,data,status)
          values ($1,'embed-source',$2,jsonb_build_object('sourceId',$3::text,'sourceType','memory_event'),$4)`,
          [memoryEmbedQueueName, key, queued, status]
        );
      await queueEvent(standardKey, "active");
      expect(await readPending()).toEqual({ count: 2, position: "mixed" });
      await queueEvent(projectionKey, "pending");
      expect(await readPending()).toEqual({ count: 2, position: "mixed" });
      await pool.query(
        `delete from local_work_queue where queue_name=$1 and job_key=$2`,
        [memoryEmbedQueueName, projectionKey]
      );

      const firstMember = await repo.addPersonalProjectSession(
        owner,
        project.projectId,
        {
          sessionId,
          expectedVersion: project.version
        }
      );
      await repo.addPersonalProjectSession(owner, project.projectId, {
        sessionId: anotherSessionId,
        expectedVersion: firstMember.project.version
      });
      await addEmbedding("message_id", unrelatedMessage);
      const projectInput = {
        sessionIds: [sessionId, anotherSessionId],
        projectId: project.projectId
      };
      const readProject = async (
        actor = owner,
        listedSessions = projectInput.sessionIds
      ) =>
        personalDesktopConversationRecallDataSchema.parse(
          await repo.getConversationRecall(actor, {
            ...projectInput,
            sessionIds: listedSessions
          })
        );
      await pool.query(`update messages set captured_at=$2 where id=$1`, [
        unrelatedMessage,
        timestamp(15)
      ]);
      expect(await readProject()).toEqual({
        indexAvailable: true,
        conversations: [],
        projectRecall: {
          conversationCount: 2,
          recallableCount: 2,
          fullyRecallableCount: 1,
          pendingRecall: { count: 1, position: "earlier" }
        }
      });
      const nonMember = await makeSession(owner);
      expect(
        (
          await readProject(owner, [
            anotherSessionId,
            anotherSessionId,
            nonMember
          ])
        ).projectRecall
      ).toEqual({
        conversationCount: 1,
        recallableCount: 1,
        fullyRecallableCount: 1
      });
      await pool.query(`update messages set captured_at=$2 where id=$1`, [
        unrelatedMessage,
        timestamp(-2)
      ]);
      expect((await readProject()).projectRecall?.pendingRecall).toEqual({
        count: 1,
        position: "recent"
      });
      expect((await readProject(otherOwner)).projectRecall).toEqual({
        conversationCount: 0,
        recallableCount: 0,
        fullyRecallableCount: 0
      });

      await pool.query(
        `update conversation_projection_processing_outbox set dispatched_at=now() where event_id=$1`,
        [awaitingDispatch]
      );
      await pool.query(
        `update local_work_queue set status='failed' where queue_name=$1 and job_key=$2`,
        [memoryEmbedQueueName, standardKey]
      );
      expect(await readPending()).toBeUndefined();
      expect(
        (await readProject()).projectRecall?.pendingRecall
      ).toBeUndefined();

      const approvalKey = randomUUID();
      const addApproval = async (actor: typeof owner, inSession: string) => {
        const { rows } = await pool.query<{ id: string }>(
          `insert into conversation_items (owner_user_id,session_id,source_kind,
            source_adapter_version,source_transport,source_record_type,
            raw_json,source_hash,idempotency_key,canonical_item_key,projection_status,metadata)
          values ($1,$2,'codex','codex-transcript-v1','transcript','event_msg',
            '{}',$3,$3,$3,'projected',jsonb_build_object(
              'approvalReview',true,'canonicalConversationItemKey',$4::text)) returning id`,
          [actor.userId, inSession, randomUUID(), approvalKey]
        );
        return rows[0]!.id;
      };
      const splitApproval = await addApproval(owner, anotherSessionId);
      await pool.query(
        `insert into memory_event_sources (memory_event_id,conversation_item_id,source_order,source_role)
         values ($1,$2,2,'derived_from')`,
        [later, splitApproval]
      );
      const afterLink = (await read([sessionId], true)).conversations[0]!;
      expect(afterLink.memoryEvents.map(({ id }) => id)).not.toContain(later);
      expect(afterLink.lcmSummaries.map(({ id }) => id)).not.toContain(summary);

      await pool.query(
        `delete from memory_node_sources where memory_node_id=$1 and memory_event_id=$2`,
        [summary, later]
      );
      await pool.query(
        `insert into memory_node_sources (memory_node_id,message_id,source_order) values ($1,$2,1)`,
        [summary, coveredBySummary]
      );
      await pool.query(
        `update messages set idempotency_key='message:' || $2 where id=$1`,
        [coveredBySummary, approvalKey]
      );
      const ownerMatch = (await read([sessionId], true, true, railIds))
        .conversations[0]!;
      expect(ownerMatch.transcriptCoverage?.map(({ id }) => id)).toContain(
        coveredBySummary
      );
      expect(ownerMatch.lcmSummaries.map(({ id }) => id)).not.toContain(
        summary
      );

      await pool.query(
        `delete from memory_event_sources where memory_event_id=$1 and conversation_item_id=$2`,
        [later, splitApproval]
      );
      await pool.query(`delete from conversation_items where id=$1`, [
        splitApproval
      ]);
      await addApproval(otherOwner, foreignSessionId);
      expect(
        (await read([sessionId], true)).conversations[0]?.lcmSummaries.map(
          ({ id }) => id
        )
      ).toContain(summary);
      await addApproval(owner, sessionId);
      expect(
        (
          await read([sessionId], true, true, railIds)
        ).conversations[0]?.transcriptCoverage?.map(({ id }) => id)
      ).not.toContain(coveredBySummary);
      await pool.query(
        `update messages set idempotency_key='message:' || $2 where id=$1`,
        [coveredBySummary, sourceKey]
      );
      expect(
        (await read([sessionId], true)).conversations[0]?.lcmSummaries.map(
          ({ id }) => id
        )
      ).toContain(summary);

      await pool.query(
        `insert into memory_node_sources (memory_node_id,message_id,source_order) values ($1,$2,2)`,
        [summary, unrelatedMessage]
      );
      const crossSessionSource = await read([sessionId], true);
      expect(
        crossSessionSource.conversations[0]?.lcmSummaries.map(({ id }) => id)
      ).not.toContain(summary);
    });

    it("includes an older exact evidence target within the bounded newest-first timeline", async () => {
      const owner = {
        userId: (
          await repo.createUser({ email: `${randomUUID()}@example.test` })
        ).id
      };
      const makeSession = async () =>
        (
          await repo.createCapturedSession(owner, {
            externalSessionId: randomUUID(),
            sourceRuntime: "codex",
            captureMethod: "transcript"
          })
        ).id;
      const [sessionId, otherSessionId] = await Promise.all([
        makeSession(),
        makeSession()
      ]);
      const eventId = randomUUID();
      const summaryId = randomUUID();
      await pool.query(
        `insert into memory_events
          (id,owner_user_id,visibility,event_type,capture_method,session_id,payload,captured_at)
        select case when n=0 then $1::uuid else gen_random_uuid() end,
          $2,'personal','captured','transcript',$3,
          jsonb_build_object('actor','agent','content','Event ' || n),
          $4::timestamptz + n * interval '1 minute'
        from generate_series(0,51) n`,
        [eventId, owner.userId, sessionId, timestamp(0)]
      );
      await pool.query(
        `with nodes as (
          insert into memory_nodes
            (id,owner_user_id,session_id,visibility,kind,summary_text,capture_method,
              source_span_end,summary_model,source_event_count)
          select case when n=0 then $1::uuid else gen_random_uuid() end,
            $2,$3,'personal','leaf','Summary ' || n,'api',
            $4::timestamptz + n * interval '1 minute','test',1
          from generate_series(0,51) n returning id
        )
        insert into memory_node_sources (memory_node_id,memory_event_id)
          select id,$5 from nodes`,
        [summaryId, owner.userId, sessionId, timestamp(0), eventId]
      );
      vi.stubGlobal("fetch", async () =>
        Response.json({
          model: embedding.model,
          dimensions: embedding.dimensions
        })
      );
      const readTimeline = async (
        targetSessionId: string,
        includeEvidence?: PersonalDesktopConversationRecallInput["includeEvidence"]
      ) => {
        const data = await repo.getConversationRecall(owner, {
          sessionIds: [targetSessionId],
          includeTimeline: true,
          includeEvidence
        });
        return personalDesktopConversationRecallDataSchema.parse(data)
          .conversations[0]!;
      };
      const ordinary = await readTimeline(sessionId);
      expect(ordinary.memoryEvents).toHaveLength(50);
      expect(ordinary.lcmSummaries).toHaveLength(50);
      expect(ordinary.memoryEvents.map(({ id }) => id)).not.toContain(eventId);
      expect(ordinary.lcmSummaries.map(({ id }) => id)).not.toContain(
        summaryId
      );

      const event = await readTimeline(sessionId, {
        kind: "memory-event",
        id: eventId
      });
      expect(event.memoryEvents.map(({ id }) => id)).toEqual([
        ...ordinary.memoryEvents.slice(0, 49).map(({ id }) => id),
        eventId
      ]);
      expect(event.lcmSummaries).toEqual(ordinary.lcmSummaries);
      const summary = await readTimeline(sessionId, {
        kind: "lcm-summary",
        id: summaryId
      });
      expect(summary.lcmSummaries.map(({ id }) => id)).toEqual([
        ...ordinary.lcmSummaries.slice(0, 49).map(({ id }) => id),
        summaryId
      ]);
      expect(summary.memoryEvents).toEqual(ordinary.memoryEvents);
      const unrelated = await readTimeline(otherSessionId, {
        kind: "memory-event",
        id: eventId
      });
      expect(unrelated.memoryEvents).toEqual([]);
    });
  }
);
