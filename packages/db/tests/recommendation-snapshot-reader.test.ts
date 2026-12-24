import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createLocalTestKeyEnvelopeEncryptionProvider,
  type PersonalGitContext
} from "@koed-labs/shared";
import {
  createDbPool,
  createMemorySourceRepository,
  readRecommendationStorageSnapshot,
  runDbMigrations
} from "../src/index.js";

const databaseUrl = process.env.DATABASE_URL;
const options = {
  envelopeEncryptionProvider: createLocalTestKeyEnvelopeEncryptionProvider(
    Buffer.alloc(32, 41).toString("base64")
  )
};
const repository = (key: string): PersonalGitContext => ({
  kind: "portable_repository",
  key: `gr_${key}`,
  root: `/fixture/${key}`,
  branch: "main",
  reason: "origin",
  checkoutId: `checkout_${key}`,
  originatingDeviceId: "reader_device",
  selectedRemote: "origin",
  anchorDisplay: `example.test/${key}`
});

describe.skipIf(!databaseUrl)(
  "Recommendation history reader in PostgreSQL",
  () => {
    let pool: pg.Pool;
    beforeAll(async () => {
      pool = createDbPool({ connectionString: databaseUrl });
      await runDbMigrations(pool);
    }, 60_000);
    afterAll(async () => {
      await pool?.end();
    });

    async function owner() {
      const repo = createMemorySourceRepository(pool, options);
      const actor = {
        userId: (
          await repo.createUser({
            email: `reader-${randomUUID()}@example.test`
          })
        ).id
      };
      const tokenHash = randomUUID();
      await pool.query(
        "insert into api_tokens(owner_user_id,name,token_hash,token_prefix) values($1,'reader',$2,'test')",
        [actor.userId, tokenHash]
      );
      const conversation = async (repositoryIdentity?: PersonalGitContext) => {
        const { id } = await repo.createCapturedSession(actor, {
          externalSessionId: randomUUID(),
          ...(repositoryIdentity ? { repositoryIdentity } : {})
        });
        await repo.createMemoryEvent(actor, {
          sessionId: id,
          projectId: "legacy",
          visibility: "personal",
          actor: "user",
          eventType: "captured",
          rawEventType: "user_message",
          content: "Invented request",
          idempotencyKey: randomUUID()
        });
        return id;
      };
      const project = async (name: string) => {
        const { projectId } = await repo.createNamedPersonalProject(actor, {
          name
        });
        const version = async () =>
          Number(
            (
              await pool.query<{ version: string }>(
                "select version from personal_named_projects where owner_user_id=$1 and project_id=$2",
                [actor.userId, projectId]
              )
            ).rows[0]!.version
          );
        return {
          projectId,
          add: async (sessionId: string) =>
            repo.addPersonalProjectSession(actor, projectId, {
              sessionId,
              expectedVersion: await version()
            }),
          exclude: async (sessionId: string) =>
            repo.excludePersonalProjectSession(actor, projectId, {
              sessionId,
              expectedVersion: await version()
            }),
          addRule: async (target: PersonalGitContext) =>
            repo.addPersonalProjectRepositoryRule(actor, projectId, {
              repository: target,
              expectedVersion: await version()
            })
        };
      };
      const read = async (projectIds: string[], includeUnassigned?: boolean) =>
        new Map(
          (
            await readRecommendationStorageSnapshot(
              pool,
              {
                ownerUserId: actor.userId,
                projectIds,
                ...(includeUnassigned === undefined
                  ? {}
                  : { includeUnassigned }),
                from: new Date(Date.now() - 86_400_000).toISOString(),
                until: new Date(Date.now() + 86_400_000).toISOString(),
                tokenHash,
                contract: {
                  model: "fixture",
                  dimensions: 1024,
                  version: "1",
                  artifactHash: "0".repeat(64),
                  tokenizer: "fixture",
                  inputTransform: "fixture",
                  pooling: "fixture",
                  normalization: "fixture"
                },
                limits: {
                  sessions: 50,
                  events: 500,
                  nodes: 500,
                  links: 500,
                  vectors: 500,
                  statementTimeoutMs: 10_000,
                  readTimeoutMs: 30_000
                }
              },
              options.envelopeEncryptionProvider
            )
          ).sessions.map((session) => [session.id, session])
        );
      return { actor, conversation, project, read };
    }

    it("reads unassigned Conversations only when asked, and only truly unassigned ones", async () => {
      const mine = await owner();
      const other = await owner();
      const selected = await mine.project("Selected");
      const elsewhere = await mine.project("Elsewhere");
      const [direct, unselected, unassigned, excluded, subagent] = [
        await mine.conversation(),
        await mine.conversation(),
        await mine.conversation(),
        await mine.conversation(),
        await mine.conversation()
      ];
      const matched = await mine.conversation(repository("orchard"));
      const foreign = await other.conversation();
      await selected.add(direct);
      await selected.addRule(repository("orchard"));
      await elsewhere.add(unselected);
      await selected.exclude(excluded);
      await pool.query(
        "update sessions set thread_source='subagent' where id=$1",
        [subagent]
      );

      const usual = await mine.read([selected.projectId]);
      expect([...usual.keys()].sort()).toEqual([direct, matched].sort());
      expect(await mine.read([selected.projectId], false)).toEqual(usual);

      const wider = await mine.read([selected.projectId], true);
      expect([...wider.keys()].sort()).toEqual(
        [direct, matched, unassigned, excluded].sort()
      );
      expect(wider.has(unselected)).toBe(false);
      expect(wider.has(foreign)).toBe(false);
      expect(wider.get(direct)).toMatchObject({
        project_ids: [selected.projectId],
        direct_project_ids: [selected.projectId],
        excluded_project_ids: []
      });
      expect(wider.get(matched)).toMatchObject({
        project_ids: [selected.projectId],
        direct_project_ids: []
      });
      expect(wider.get(unassigned)).toMatchObject({
        project_ids: [],
        direct_project_ids: [],
        excluded_project_ids: []
      });
      expect(wider.get(excluded)).toMatchObject({
        project_ids: [],
        excluded_project_ids: [selected.projectId]
      });
    });

    it("does not treat an unresolved membership as unassigned", async () => {
      const mine = await owner();
      const selected = await mine.project("Selected");
      const unassigned = await mine.conversation();
      expect(
        (await mine.read([selected.projectId], true)).has(unassigned)
      ).toBe(true);
      // A received membership whose Conversation is not verified yet.
      const held = await mine.conversation();
      const { membership } = await selected.add(held);
      await pool.query(
        `insert into personal_membership_entities(owner_user_id,project_identity,entity_identity,entity_kind,state,local_project_id,local_entity_id)
         values($1,$2,$3,'direct','pending',$4,(select inclusion_id from personal_project_inclusions
           where owner_user_id=$1 and project_id=$4 and logical_session_id=$5))`,
        [
          mine.actor.userId,
          randomUUID(),
          randomUUID(),
          selected.projectId,
          membership.logicalSessionId
        ]
      );
      expect([...(await mine.read([selected.projectId], true)).keys()]).toEqual(
        [unassigned]
      );
      const entity = `entity-${randomUUID()}`;
      await pool.query(
        `insert into personal_membership_entities(owner_user_id,project_identity,entity_identity,entity_kind,state)
         values($1,$2,$3,'rule','pending')`,
        [mine.actor.userId, randomUUID(), entity]
      );
      await expect(mine.read([selected.projectId], true)).rejects.toThrow(
        /still being resolved/
      );
      // The usual selection does not depend on proving an absence.
      expect((await mine.read([selected.projectId])).size).toBe(0);
    });
  }
);
