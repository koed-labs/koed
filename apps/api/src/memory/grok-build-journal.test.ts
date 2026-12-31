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
  registerGrokBuildCaller,
  prepareGrokBuildHistory
} from "./grok-build-journal.js";

// Keep the journal, signing, storage and Projection real. Substitute only
// the native history snapshot, so no signed-in client or profile is needed.
const history = vi.hoisted(() => ({
  grokBuildHistoryGrant: vi.fn(),
  discoverGrokBuildHistory: vi.fn(),
  readGrokBuildHistory: vi.fn()
}));
vi.mock("@koed-labs/mcp-server/grok-build-journal", async (load) => ({
  ...(await load<typeof import("@koed-labs/mcp-server/grok-build-journal")>()),
  ...history
}));

const databaseUrl = process.env.DATABASE_URL;
describe.skipIf(!databaseUrl)("local Grok Build journal", () => {
  const pool = createDbPool({ connectionString: databaseUrl });
  beforeAll(() => runDbMigrations(pool), 60_000);
  afterAll(() => pool.end());
  async function fixture(installation: "cli" | "desktop") {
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
    const signer: Parameters<typeof captureGrokBuildTurn>[2] = ({
      originKeyId
    }) => ({
      keyId: originKeyId,
      deviceInstanceId,
      deploymentId,
      publicKey: exportConversationSourceReplicationPublicKey(key.publicKey),
      sign: (data) => sign(null, data, key.privateKey).toString("base64url")
    });
    const prepare = (partial = false) => {
      const snapshot = grokBuildDigest(bytes);
      history.grokBuildHistoryGrant.mockReturnValue({ deviceInstanceId });
      history.discoverGrokBuildHistory.mockResolvedValue([
        {
          snapshot,
          folder,
          frontierOffset: partial ? bytes.length * 2 : bytes.length,
          created: now,
          latestActivityAt: new Date(now).toISOString()
        }
      ]);
      history.readGrokBuildHistory.mockResolvedValue({
        bytes,
        lines: 3,
        ...(partial ? { snapshotLines: 6 } : {})
      });
      return prepareGrokBuildHistory(context, storage, signer, user.id, {
        installation,
        externalSessionId,
        historyId: randomUUID(),
        snapshot
      });
    };
    const capture = (send: boolean) =>
      captureGrokBuildTurn(
        context,
        storage,
        signer,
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
    return {
      repo,
      actor,
      initial,
      policy,
      externalSessionId,
      bytes,
      capture,
      prepare,
      pause(value: boolean) {
        paused = value;
      },
      revoke(value: boolean) {
        revoked = value;
      },
      original(value: boolean) {
        original = value;
      },
      next(id: string = randomUUID()) {
        turnId = id;
        offset += bytes.length;
      },
      events: () =>
        repo.listLcmGraphEvents(actor, {
          sessionId: initial.sessionId,
          threadId: externalSessionId,
          includeContent: true
        })
    };
  }
  it("rolls back every Grok block on a late observation conflict and replays once", async () => {
    const f = await fixture("cli");
    const write = f.repo.createConversationItems.bind(f.repo);
    const spy = vi
      .spyOn(f.repo, "createConversationItems")
      .mockImplementationOnce((actor, input) => {
        const items = [...input.items];
        expect(items).toHaveLength(3);
        // The final response reuses the prompt observation identity with different bytes.
        items[2] = { ...items[2]!, idempotencyKey: items[0]!.idempotencyKey };
        return write(actor, { ...input, items });
      });
    await expect(f.capture(true)).rejects.toMatchObject({
      code: "observation_integrity_conflict"
    });
    spy.mockRestore();
    const counts = async () =>
      (
        await pool.query(
          "select count(*)::int as items, count(distinct xmin::text)::int as transactions from conversation_item_observations where owner_user_id=$1",
          [f.actor.userId]
        )
      ).rows[0];
    expect(await counts()).toEqual({ items: 0, transactions: 0 });
    expect(await f.capture(false)).toEqual({ status: "done" });
    expect(await f.capture(true)).toEqual({ status: "done" });
    expect(await counts()).toEqual({ items: 3, transactions: 1 });
    expect(await f.events()).toHaveLength(3);
  });

  it.each(["cli", "desktop"] as const)(
    "recovers %s after append, skips a pause and starts a successor",
    async (installation) => {
      const f = await fixture(installation);
      const { repo, actor, initial, policy, bytes, capture } = f;
      const initialOffset = installation === "cli" ? bytes.length : 0;
      if (installation === "cli") {
        f.pause(true);
        expect(await capture(false)).toEqual({ status: "excluded" });
        f.pause(false);
        f.next();
        expect(await capture(false)).toEqual({
          status: "ready",
          initialOffset
        });
      } else expect(await capture(false)).toMatchObject({ status: "ready" });
      f.original(false);
      await expect(capture(true)).rejects.toMatchObject({ statusCode: 409 });
      f.original(true);
      const create = vi
        .spyOn(repo, "createConversationItems")
        .mockRejectedValueOnce(new Error("interrupted"));
      await expect(capture(true)).rejects.toThrow("interrupted");
      create.mockRestore();
      expect(await capture(false)).toEqual({ status: "done" });
      expect(await capture(true)).toEqual({ status: "done" });
      f.next(second);
      expect(await capture(false)).toMatchObject({
        status: "ready",
        prefix: {
          startOffset: initialOffset,
          endOffset: initialOffset + bytes.length,
          digest: grokBuildDigest(bytes)
        }
      });
      expect(await capture(true)).toMatchObject({ status: "done" });
      f.next();
      f.pause(true);
      expect(await capture(true)).toEqual({ status: "excluded" });
      f.pause(false);
      f.revoke(true);
      await expect(capture(true)).rejects.toMatchObject({ statusCode: 409 });
      f.revoke(false);
      f.next();
      expect(await capture(true)).toMatchObject({ status: "done" });
      const artifacts = await pool.query(
        "select id,session_id,journal_start_offset,provider_cursor_offset from conversation_source_artifacts where owner_user_id=$1 order by journal_start_offset",
        [actor.userId]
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
      const events = await f.events();
      expect(artifacts.rows[0].session_id).toBe(initial.sessionId);
      expect(events.filter((e) => e.actor === "tool")).toHaveLength(3);
      expect(events.filter((e) => e.actor !== "tool")).toHaveLength(6);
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

  it.each(["cli", "desktop"] as const)(
    "settles an excluded %s replay before the next adjacent turn",
    async (installation) => {
      const f = await fixture(installation);
      const create = vi
        .spyOn(f.repo, "createConversationItems")
        .mockRejectedValueOnce(new Error("interrupted"));
      await expect(f.capture(true)).rejects.toThrow("interrupted");
      f.pause(true);
      f.original(false);
      await expect(f.capture(false)).rejects.toMatchObject({ statusCode: 409 });
      f.original(true);
      expect(await f.capture(false)).toEqual({ status: "excluded" });
      expect(create).toHaveBeenCalledOnce();
      f.pause(false);
      for (let i = 0; i < 2; i++) {
        f.next();
        expect(await f.capture(true)).toEqual({ status: "done" });
        expect(await f.capture(false)).toEqual({ status: "done" });
      }
      expect(await f.events()).toHaveLength(6);
    }
  );
  it("signs only the history prefix and resumes after the excluded suffix", async () => {
    const f = await fixture("cli");
    const prepared = await f.prepare(true);
    expect(prepared).toMatchObject({
      status: "ready",
      partial: true,
      digest: grokBuildDigest(f.bytes)
    });
    expect(await f.prepare(true)).toEqual(prepared);
    f.next();
    f.next();
    expect(await f.capture(false)).toEqual({
      status: "ready",
      prefix: {
        startOffset: 0,
        endOffset: f.bytes.length,
        digest: grokBuildDigest(f.bytes)
      }
    });
    expect(await f.capture(true)).toEqual({ status: "done" });
    expect(await f.events()).toHaveLength(3);
  });
  it.each(["initial", "history", "successor"] as const)(
    "recovers an empty CLI %s journal after interruption",
    async (stage) => {
      const f = await fixture("cli");
      if (stage === "successor") {
        expect(await f.prepare()).toMatchObject({ status: "ready" });
        f.next();
        f.next(); // gap after the imported snapshot
      }
      vi.spyOn(f.repo, "appendConversationSourceSegment").mockRejectedValueOnce(
        new Error("interrupted")
      );
      await expect(
        stage === "history" ? f.prepare() : f.capture(true)
      ).rejects.toThrow("interrupted");
      if (stage === "initial") {
        f.pause(true);
        expect(await f.capture(false)).toEqual({ status: "excluded" });
        f.pause(false);
      }
      if (stage !== "successor") f.next();
      expect(await f.capture(false)).toEqual(
        stage === "successor"
          ? {
              status: "ready",
              prefix: {
                startOffset: 0,
                endOffset: f.bytes.length,
                digest: grokBuildDigest(f.bytes)
              }
            }
          : { status: "ready", initialOffset: f.bytes.length }
      );
      expect(await f.capture(true)).toEqual({ status: "done" });
      f.next();
      expect(await f.capture(false)).toMatchObject({
        status: "ready",
        prefix: { digest: grokBuildDigest(f.bytes) }
      });
      expect(await f.capture(true)).toEqual({ status: "done" });
      expect(await f.events()).toHaveLength(6);
    }
  );
});
