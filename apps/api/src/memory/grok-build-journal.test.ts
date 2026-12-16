import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi
} from "vitest";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "@koed-labs/db";
import { exportConversationSourceReplicationPublicKey } from "@koed-labs/shared";
import { grokBuildDigest } from "@koed-labs/mcp-server/grok-build-journal";
import {
  exampleTurn,
  deviceInstanceId,
  first,
  session,
  folder,
  prompt,
  reply,
  second
} from "../../../../packages/mcp-server/tests/grok-build-fixtures.js";
import { grokBuildExternalSessionId } from "../../../../packages/mcp-server/src/grok-build-events.js";
import type { ApiRouteContext } from "../server/context.js";
import { createFilesystemConversationSourceStorage } from "./conversation-source-storage.js";
import {
  captureGrokBuildTurn,
  registerGrokBuildCaller
} from "./grok-build-journal.js";

const databaseUrl = process.env.DATABASE_URL;
describe.skipIf(!databaseUrl)("local Grok Build journal", () => {
  const pool = createDbPool({ connectionString: databaseUrl });
  beforeAll(() => runDbMigrations(pool), 60_000);
  afterAll(() => pool.end());
  it.each(["cli", "desktop"] as const)(
    "recovers %s after append, skips a pause and starts a successor",
    async (installation) => {
      const koedHome = mkdtempSync(path.join(tmpdir(), "grok-journal-"));
      onTestFinished(() => rmSync(koedHome, { force: true, recursive: true }));
      const repo = createMemorySourceRepository(pool);
      const user = await repo.createUser({
        email: randomUUID() + "@example.test"
      });
      const actor = { userId: user.id };
      const storage = createFilesystemConversationSourceStorage(koedHome);
      const key = generateKeyPairSync("ed25519");
      const deploymentId = randomUUID();
      const source = {
        installation,
        sessionId: session,
        profile: "/demo",
        deviceInstanceId
      };
      const externalSessionId = grokBuildExternalSessionId(source);
      const bytes = exampleTurn(installation === "desktop");
      const now = Date.now();
      let paused = false;
      let revoked = false;
      let offset = 0;
      let turnId: string = first;
      let original = true;
      const policy = vi
        .spyOn(repo, "getEffectiveCapturePolicy")
        .mockImplementation(async () => ({
          captureState: "enabled",
          paused,
          visibility: "personal",
          captureNotBefore: null,
          pauseUntil: null,
          source: "default",
          policy: null
        }));
      const context = {
        config: { koedHome },
        requireRepository: () => repo,
        capture: { scheduleProjectedMemoryEventProcessing: vi.fn() }
      } as unknown as ApiRouteContext;
      const folderObservation = {
        identity: {
          folderId: randomUUID(),
          originatingDeviceId: deviceInstanceId,
          originatingDeploymentId: deploymentId,
          originatingProfileId: randomUUID(),
          directoryIncarnationId: randomUUID()
        },
        capturedPath: folder,
        normalizedPath: folder,
        observedAt: new Date(now).toISOString()
      };
      const caller = () =>
        registerGrokBuildCaller(
          context,
          user.id,
          { installation, externalSessionId },
          () =>
            revoked
              ? null
              : {
                  requestedAt: now,
                  request: {
                    ...source,
                    revision: 1,
                    turnId,
                    folder,
                    kind: "request",
                    start: null,
                    promptDigest: grokBuildDigest(prompt)
                  },
                  folderObservation,
                  repositoryIdentity: undefined
                }
        );
      paused = true;
      await expect(caller()).rejects.toMatchObject({ statusCode: 409 });
      paused = false;
      const initial = await caller();
      expect(await caller()).toEqual(initial);
      expect(
        (
          await pool.query(
            "select id from conversation_items where session_id=$1",
            [initial.sessionId]
          )
        ).rows
      ).toHaveLength(0);
      const capture = (send: boolean) =>
        captureGrokBuildTurn(
          context,
          storage,
          ({ originKeyId }) => ({
            keyId: originKeyId,
            deviceInstanceId,
            deploymentId,
            publicKey: exportConversationSourceReplicationPublicKey(
              key.publicKey
            ),
            sign: (data) =>
              sign(null, data, key.privateKey).toString("base64url")
          }),
          actor.userId,
          {
            installation,
            turnId,
            bytesBase64: send ? bytes.toString("base64") : undefined
          },
          () =>
            revoked
              ? null
              : {
                  turn: {
                    ...source,
                    externalSessionId,
                    revision: 1,
                    ownerId: user.id,
                    turnId,
                    folder,
                    kind: "request",
                    requestedAt: now,
                    completedAt: now + 1,
                    start: offset ? { fileId: "1:2:3", offset } : null,
                    end: { fileId: "1:2:3", offset: offset + bytes.length },
                    promptDigest: grokBuildDigest(prompt),
                    answerDigest: grokBuildDigest(reply),
                    rangeDigest: original
                      ? grokBuildDigest(bytes)
                      : "a".repeat(64)
                  },
                  folderObservation,
                  repositoryIdentity: undefined
                }
        );
      const initialOffset = installation === "cli" ? bytes.length : 0;
      if (installation === "cli") {
        paused = true;
        expect(await capture(false)).toEqual({ status: "excluded" });
        paused = false;
        turnId = randomUUID();
        offset = initialOffset;
        expect(await capture(false)).toEqual({
          status: "ready",
          initialOffset
        });
      } else expect(await capture(false)).toMatchObject({ status: "ready" });
      original = false;
      await expect(capture(true)).rejects.toMatchObject({ statusCode: 409 });
      original = true;
      const create = vi
        .spyOn(repo, "createConversationItems")
        .mockRejectedValueOnce(new Error("interrupted"));
      await expect(capture(true)).rejects.toThrow("interrupted");
      create.mockRestore();
      expect(await capture(false)).toEqual({ status: "done" });
      expect(await capture(true)).toEqual({ status: "done" });
      offset += bytes.length;
      turnId = second;
      expect(await capture(false)).toMatchObject({
        status: "ready",
        prefix: {
          startOffset: initialOffset,
          endOffset: offset,
          digest: grokBuildDigest(bytes)
        }
      });
      expect(await capture(true)).toMatchObject({ status: "done" });
      offset += bytes.length;
      paused = true;
      turnId = randomUUID();
      expect(await capture(true)).toEqual({ status: "excluded" });
      paused = false;
      revoked = true;
      await expect(capture(true)).rejects.toMatchObject({ statusCode: 409 });
      revoked = false;
      offset += bytes.length;
      turnId = randomUUID();
      expect(await capture(true)).toMatchObject({ status: "done" });
      const artifacts = await pool.query(
        "select id,session_id,journal_start_offset,provider_cursor_offset from conversation_source_artifacts where owner_user_id=$1 order by journal_start_offset",
        [user.id]
      );
      expect(
        artifacts.rows.map((row) => [
          Number(row.journal_start_offset),
          Number(row.provider_cursor_offset)
        ])
      ).toEqual([
        [initialOffset, initialOffset + 2 * bytes.length],
        [initialOffset + 3 * bytes.length, initialOffset + 4 * bytes.length]
      ]);
      const events = await repo.listLcmGraphEvents(actor, {
        sessionId: artifacts.rows[0].session_id,
        threadId: externalSessionId,
        includeContent: true
      });
      expect(artifacts.rows[0].session_id).toBe(initial.sessionId);
      expect(events).toHaveLength(6);
      expect(policy).toHaveBeenCalledWith(
        actor,
        expect.objectContaining({
          projectId: folder,
          sessionId: artifacts.rows[0].session_id,
          includeCaptureBoundary: true
        })
      );
    },
    30000
  );
});
