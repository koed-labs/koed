import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  ensureDeviceIdentity,
  readSourceFolderObservation,
  resolveKoedServerPaths
} from "@koed-labs/server";
import {
  antigravityTurnCompletionEvent,
  type AntigravityCaptureScope,
  type ConversationSourceRewriteFrontier
} from "@koed-labs/shared";
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAntigravityHistoricalProviderAdapter } from "../src/antigravity-historical-import.js";
import { startHistoricalIngestionCoordinator } from "../src/historical-ingestion-coordinator.js";
import {
  listAntigravityCaptureSignals,
  recordAntigravityCapture
} from "../src/antigravity-capture-signals.js";
import * as antigravitySessionList from "../src/antigravity-session-list.js";
import {
  captureAntigravityTranscript,
  registerAntigravityRecallSource
} from "../src/antigravity-transcript-capture.js";
import { startAntigravityTranscriptWatcher } from "../src/antigravity-transcript-watcher.js";
import {
  observeAntigravityTurn,
  type AntigravityObservedTurn
} from "../src/antigravity-transcript-range.js";
import type { RawConversationItemRequest } from "../src/conversation-source-types.js";
import { MemoryApiError, type MemoryApiClient } from "../src/index.js";

const externalSessionId = "39bdf04f-2008-4129-a62b-256e1a05ac52";
const sessionId = "89ca91e9-8552-4db2-ad82-ff8590201cf5";
const consentAt = new Date(Date.now() - 60_000).toISOString();
type SourceStart = {
  sourceComponentId?: string;
  journalStartOffset: number;
  journalStartLine: number;
  liveStartOffset: number;
  liveStartLine: number;
  sourceFingerprint: string;
  antigravityCaptureScope?: AntigravityCaptureScope;
};
type ArtifactFixture = SourceStart & {
  id: string;
  sessionId: string;
  sourceGenerationId: string;
  closureHash: string | null;
  providerCursorOffset: number;
  providerCursorLine: number;
};
type AppendInput = {
  expectedProviderOffset: number;
  expectedProviderLine: number;
  sourceEndOffset: number;
  sourceEndLine: number;
  plaintextSize: number;
  plaintextDigest: string;
  bytesBase64: string;
};
type SegmentFixture = AppendInput & {
  id: string;
  segmentIndex: number;
  sourceStartOffset: number;
  sourceStartLine: number;
};
const line = ({
  index,
  seconds,
  text,
  assistant = false,
  status = "DONE"
}: {
  index: number;
  seconds: number;
  text: string;
  assistant?: boolean;
  status?: string;
}) =>
  `${JSON.stringify({
    step_index: index,
    source: assistant ? "MODEL" : "USER_EXPLICIT",
    type: assistant ? "PLANNER_RESPONSE" : "USER_INPUT",
    status,
    created_at: new Date(Date.parse(consentAt) + seconds * 1_000).toISOString(),
    content: assistant ? text : `<USER_REQUEST>\n${text}\n</USER_REQUEST>`
  })}\n`;

const observeTurn = async (file: string, end?: number) => {
  const handle = await open(file, "r");
  try {
    return (
      (await observeAntigravityTurn(
        handle,
        end ?? (await handle.stat()).size
      )) ?? undefined
    );
  } finally {
    await handle.close();
  }
};

const recordObservedStop = async (
  koedHome: string,
  home: string,
  revision: number,
  payload: Record<string, unknown>,
  surface: "app" | "cli"
) => {
  expect(
    await recordAntigravityCapture(
      koedHome,
      home,
      revision,
      { ...payload, hookEventName: "PreInvocation", invocationNum: 0 },
      surface
    )
  ).toBe(true);
  return recordAntigravityCapture(koedHome, home, revision, payload, surface);
};

const fixture = async (
  use: (context: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
  surface: "cli" | "app" = "cli"
) => {
  const context = await createFixture(surface);
  try {
    await use(context);
  } finally {
    await rm(context.home, { recursive: true });
  }
};

const createFixture = async (surface: "cli" | "app") => {
  const home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "antigravity-capture-"))
  );
  const koedHome = path.join(home, "koed-runtime");
  const cwd = path.join(home, "workspace");
  const logs = path.join(
    home,
    ".gemini",
    surface === "cli" ? "antigravity-cli" : "antigravity",
    "brain",
    externalSessionId,
    ".system_generated",
    "logs"
  );
  await mkdir(logs, { recursive: true });
  await mkdir(cwd);
  const file = path.join(logs, "transcript.jsonl");
  const journal = new Map<string, SegmentFixture[]>();
  const cursors = new Map<string, unknown>();
  const artifacts: ArtifactFixture[] = [];
  const capture = {
    consent: { revision: 1, updatedAt: consentAt },
    connected: true,
    paused: false,
    captureNotBefore: null as string | null
  };
  const addArtifact = (
    input: SourceStart,
    sourceGenerationId: string = randomUUID()
  ) => {
    const artifact = {
      ...input,
      id: randomUUID(),
      sessionId,
      sourceGenerationId,
      closureHash: null,
      providerCursorOffset: input.journalStartOffset,
      providerCursorLine: input.journalStartLine
    };
    artifacts.push(artifact);
    return { artifact };
  };
  const client = {
    lookupConversationSourceArtifact: vi.fn(
      async (
        input: {
          sourceComponentId?: string;
          earliestJournalStart?: boolean;
        } = {}
      ) => {
        const matches = artifacts.filter(
          (entry) =>
            (entry.sourceComponentId ?? "main") ===
            (input.sourceComponentId ?? "main")
        );
        const match = input.earliestJournalStart
          ? matches.sort(
              (left, right) =>
                left.journalStartOffset - right.journalStartOffset
            )[0]
          : matches.at(-1);
        if (!match) throw new MemoryApiError("not found", { status: 404 });
        return { artifact: match };
      }
    ),
    getEffectiveCapturePolicy: vi.fn(async () => ({
      policy: {
        captureState: "enabled",
        paused: capture.paused,
        visibility: "personal",
        captureNotBefore: capture.captureNotBefore
      }
    })),
    ensureConversationSourceArtifact: vi.fn(
      async (
        input: SourceStart & {
          sourceSession?: {
            cwd?: string;
            metadata?: { antigravityWorkspacePaths?: string[] };
          };
        }
      ) =>
        addArtifact(
          input.sourceSession
            ? {
                ...input,
                antigravityCaptureScope: {
                  cwd: input.sourceSession.cwd ?? null,
                  ...(input.sourceSession.metadata?.antigravityWorkspacePaths
                    ? {
                        workspacePaths:
                          input.sourceSession.metadata.antigravityWorkspacePaths
                      }
                    : {})
                }
              }
            : input
        )
    ),
    finalizeConversationSourceArtifact: vi.fn(async () => {
      artifacts.at(-1)!.closureHash = "a".repeat(64);
      return { artifact: artifacts.at(-1) };
    }),
    createConversationSourceSuccessorGeneration: vi.fn(
      async (
        _id: string,
        input: {
          sourceGenerationId: string;
          expectedParentClosureHash: string;
          sourceRewrite: ConversationSourceRewriteFrontier;
        }
      ) =>
        addArtifact(
          { ...artifacts.at(-1)!, ...input.sourceRewrite },
          input.sourceGenerationId
        )
    ),
    appendConversationSourceSegment: vi.fn(
      async (id: string, input: AppendInput) => {
        const segments = journal.get(id) ?? [];
        const artifact = artifacts.find((entry) => entry.id === id)!;
        expect(input.expectedProviderOffset).toBe(
          artifact.providerCursorOffset
        );
        expect(input.expectedProviderLine).toBe(artifact.providerCursorLine);
        segments.push({
          ...input,
          id: randomUUID(),
          segmentIndex: segments.length,
          sourceStartOffset: input.expectedProviderOffset,
          sourceStartLine: input.expectedProviderLine
        });
        journal.set(id, segments);
        artifact.providerCursorOffset = input.sourceEndOffset;
        artifact.providerCursorLine = input.sourceEndLine;
        return { artifact };
      }
    ),
    getConversationSourceCursor: vi.fn(async (id: string) => ({
      cursor: cursors.get(id) ?? null
    })),
    listConversationSourceSegments: vi.fn(
      async (id: string, { afterOffset }: { afterOffset: number }) => ({
        segments: (journal.get(id) ?? [])
          .filter((segment) => segment.sourceEndOffset > afterOffset)
          .slice(0, 1)
      })
    ),
    getConversationSourceSegmentContent: vi.fn(
      async (id: string, segmentId: string) => ({
        bytesBase64: journal
          .get(id)
          ?.find((segment) => segment.id === segmentId)?.bytesBase64
      })
    ),
    createConversationItems: vi.fn(
      async ({ items }: { items: RawConversationItemRequest[] }) => ({
        items: items.map((item) => ({ ...item, id: item.idempotencyKey }))
      })
    ),
    projectConversationItems: vi.fn(async () => ({})),
    advanceConversationSourceCursor: vi.fn(
      async (id: string, value: unknown) => {
        cursors.set(id, value);
        return {};
      }
    )
  };
  const pass = async (
    sourceEndOffset?: number,
    turn?: AntigravityObservedTurn,
    registerOnly?: () => boolean
  ) => {
    const input = {
      client: client as unknown as MemoryApiClient,
      home,
      koedHome,
      cwd,
      externalSessionId,
      surface,
      observedTurn: turn ?? (await observeTurn(file, sourceEndOffset)),
      readConsent: () => (capture.connected ? capture.consent : null)
    };
    return registerOnly
      ? registerAntigravityRecallSource({
          ...input,
          stillObserved: registerOnly
        })
      : captureAntigravityTranscript(input);
  };
  const retained = () =>
    [...journal.values()]
      .flat()
      .map((segment) =>
        Buffer.from(segment.bytesBase64, "base64").toString("utf8")
      )
      .join("");
  const projected = () =>
    client.createConversationItems.mock.calls
      .flatMap(([{ items }]) => items)
      .flatMap((item) => (item.rawText === undefined ? [] : [item.rawText]));
  const registerHistoryFrontier = (text: string) =>
    addArtifact({
      journalStartOffset: 0,
      journalStartLine: 0,
      liveStartOffset: Buffer.byteLength(text),
      liveStartLine: text.split("\n").length - 1,
      sourceFingerprint: createHash("sha256")
        .update(
          JSON.stringify([
            `antigravity-${surface}-transcript-v1`,
            externalSessionId,
            cwd
          ])
        )
        .digest("hex")
    });
  return {
    home,
    koedHome,
    cwd,
    file,
    pass,
    client,
    capture,
    retained,
    projected,
    registerHistoryFrontier
  };
};

describe.skipIf(process.platform === "win32")(
  "first-turn Antigravity Recall",
  () => {
    it("continues Capture after a permanently oversized native record", () =>
      fixture(async ({ file, home, cwd, client, retained }) => {
        const oversized =
          line({ index: 0, seconds: 1, text: "test request" }) +
          line({
            index: 1,
            seconds: 1,
            text: "x".repeat(4 * 1024 * 1024),
            assistant: true
          });
        const next = line({
          index: 2,
          seconds: 2,
          text: "next authorized record"
        });
        const koedHome = path.join(home, "koed-oversized-runtime");
        await writeFile(file, oversized);
        const stop = {
          conversationId: externalSessionId,
          cwd,
          workspacePaths: [cwd],
          transcriptPath: await realpath(file),
          hookEventName: "Stop",
          fullyIdle: true
        };
        expect(await recordObservedStop(koedHome, home, 1, stop, "app")).toBe(
          true
        );
        await appendFile(file, next);
        expect(await recordObservedStop(koedHome, home, 1, stop, "app")).toBe(
          true
        );
        const onError = vi.fn();
        const watcher = await startAntigravityTranscriptWatcher({
          client: client as unknown as MemoryApiClient,
          executablePath: "/unused/app",
          koedHome,
          home,
          env: {},
          surface: "app",
          readConsent: () => ({ revision: 1, updatedAt: consentAt }),
          onError
        });
        try {
          for (let iteration = 0; iteration < 5; iteration++)
            await watcher.scanNow();
          expect(retained()).toBe(next);
          expect(onError).toHaveBeenCalledExactlyOnceWith(
            "antigravity_transcript_record_too_large"
          );
        } finally {
          await watcher.stop();
        }
      }, "app"));

    it.each(["app", "cli"] as const)(
      "registers a %s Conversation without retaining its unfinished turn",
      (surface) =>
        fixture(async ({ client, file, pass, retained, projected }) => {
          const request = line({
            index: 0,
            seconds: 1,
            text: "Synthetic first request"
          });
          await writeFile(file, request);
          expect(await pass(undefined, undefined, () => true)).toBe(true);
          expect(client.ensureConversationSourceArtifact).toHaveBeenCalledTimes(
            1
          );
          expect(retained()).toBe("");
          expect(projected()).toEqual([]);
          const reply = line({
            index: 1,
            seconds: 2,
            text: "Synthetic reply",
            assistant: true
          });
          await appendFile(file, reply);
          await pass();
          expect(client.ensureConversationSourceArtifact).toHaveBeenCalledTimes(
            1
          );
          expect(retained()).toBe(request + reply);
          expect(projected()).toEqual([
            "Synthetic first request",
            "Synthetic reply"
          ]);
        }, surface)
    );

    it("never reserves a newer turn ahead of an earlier queued Capture", () =>
      fixture(async ({ client, file, pass }) => {
        const first = line({ index: 0, seconds: 1, text: "Earlier request" });
        const second = line({ index: 1, seconds: 3, text: "Second request" });
        await writeFile(file, first + second);
        expect(await pass(undefined, undefined, () => true)).toBe(false);
        expect(client.ensureConversationSourceArtifact).not.toHaveBeenCalled();
      }));

    it("does not register while paused or when the pre-tool observation is withdrawn", () =>
      fixture(async ({ client, capture, file, pass }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: 1, text: "Synthetic first request" })
        );
        capture.paused = true;
        expect(await pass(undefined, undefined, () => true)).toBe(false);
        capture.paused = false;
        expect(await pass(undefined, undefined, () => false)).toBe(false);
        expect(client.ensureConversationSourceArtifact).not.toHaveBeenCalled();
      }));
  }
);

describe.skipIf(process.platform === "win32")(
  "Antigravity Historical Import",
  () => {
    it("discovers older conversations using native activity and ignores incomplete tails", () =>
      fixture(async ({ home, cwd, file }) => {
        const consentId = randomUUID();
        const older = new Date(Date.now() - 40 * 86_400_000);
        const adapter = createAntigravityHistoricalProviderAdapter({
          client: {} as MemoryApiClient,
          home,
          koedHome: home,
          executablePath: "/not-executed/agy",
          env: {},
          liveAfterMs: Date.parse(consentAt),
          consentId,
          readConsentId: () => consentId,
          signal: new AbortController().signal,
          discoverFolders: async () => new Map([[externalSessionId, cwd]])
        });
        const current = line({ index: 0, seconds: -1, text: "Recent request" });
        const incomplete = line({
          index: 1,
          seconds: 2,
          text: "Incomplete tail"
        }).slice(0, -1);
        await writeFile(file, current + incomplete);
        await utimes(file, older, older);
        expect(await adapter.discoverCandidates!()).toMatchObject([
          {
            latestActivityAt: new Date(
              Date.parse(consentAt) - 1_000
            ).toISOString()
          }
        ]);
        await writeFile(
          file,
          line({ index: 0, seconds: -40 * 86_400, text: "Stale request" }) +
            incomplete
        );
        expect(await adapter.discoverCandidates!()).toMatchObject([
          {
            latestActivityAt: new Date(
              Date.parse(consentAt) - 40 * 86400000
            ).toISOString()
          }
        ]);
      }));

    it.each(["cli", "app"] as const)(
      "dates an older %s Conversation by its eligible prefix after a live turn",
      (surface) =>
        fixture(async ({ home, cwd, file }) => {
          const consentId = randomUUID();
          const adapter = createAntigravityHistoricalProviderAdapter({
            client: {} as MemoryApiClient,
            home,
            koedHome: home,
            executablePath: "/not-executed/agy",
            env: {},
            liveAfterMs: Date.parse(consentAt),
            consentId,
            readConsentId: () => consentId,
            signal: new AbortController().signal,
            surface,
            discoverFolders: async () => new Map([[externalSessionId, cwd]])
          });
          const earlier = line({
            index: 0,
            seconds: -14 * 86_400,
            text: "Earlier request"
          });
          await writeFile(
            file,
            earlier + line({ index: 1, seconds: 4, text: "Later live request" })
          );
          const candidates = await adapter.discoverCandidates!(
            undefined,
            undefined,
            consentAt
          );
          expect(
            adapter.selectCandidates(candidates, new Date(consentAt))
          ).toEqual([
            expect.objectContaining({
              candidateId: externalSessionId,
              latestActivityAt: new Date(
                Date.parse(consentAt) - 14 * 86_400_000
              ).toISOString(),
              frontierOffset: Buffer.byteLength(earlier)
            })
          ]);
        }, surface)
    );

    it("extends a capped checkpoint across pages, preserves completed work and honours a shorter range", () =>
      fixture(async ({ home, cwd, file }) => {
        const folders = new Map<string, string>();
        for (let i = 0; i < 53; i++) {
          const id = i === 0 ? externalSessionId : randomUUID();
          const target = file.replace(externalSessionId, id);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(
            target,
            line({
              index: 0,
              seconds: i === 52 ? -45 * 86400 : -i - 1,
              text: "Earlier conversation"
            })
          );
          folders.set(id, cwd);
        }
        const discoverFolders = vi.fn(async () => folders);
        const adapter = createAntigravityHistoricalProviderAdapter({
          client: {} as MemoryApiClient,
          home,
          koedHome: home,
          executablePath: "/not-executed/agy",
          env: {},
          liveAfterMs: Date.parse(consentAt),
          consentId: "grant",
          readConsentId: () => "grant",
          signal: new AbortController().signal,
          discoverFolders
        });
        const anchorAt = new Date().toISOString();
        const state = path.join(home, "state");
        await mkdir(state, { recursive: true });
        await writeFile(
          path.join(state, "antigravity-historical-ingestion.json"),
          JSON.stringify({
            version: 2,
            selectionScope: "grant",
            selectionFrozen: true,
            runCompleted: true,
            history: {
              anchorAt,
              lookbackDays: "all",
              windowDays: 7,
              pages: [],
              pageIndex: 0
            },
            selections: [
              {
                aiClient: "antigravity",
                candidateId: externalSessionId,
                frontierOffset: 10,
                frontierLine: 1,
                latestActivityAt: consentAt,
                terminalState: "completed"
              }
            ]
          })
        );
        const processNextBatch: typeof adapter.processNextBatch = async ({
          selection
        }) => ({ state: "waiting", selection });
        const start = (lookbackDays: "all" | number) =>
          startHistoricalIngestionCoordinator({
            adapter: { ...adapter, processNextBatch },
            koedHome: home,
            selectionScope: "grant",
            retryMs: 1000,
            config: { lookbackDays, windowDays: 7 }
          });
        const first = start("all");
        try {
          await vi.waitFor(() =>
            expect(first.snapshot().selections).toHaveLength(53)
          );
          expect(first.snapshot().history?.pages).toHaveLength(3);
          expect(first.selectionFor(externalSessionId)).toMatchObject({
            frontierOffset: 10,
            terminalState: "completed"
          });
        } finally {
          await first.stop();
        }
        const narrow = start(7);
        try {
          await vi.waitFor(() =>
            expect(narrow.snapshot().selections).toHaveLength(52)
          );
          expect(narrow.snapshot().history?.anchorAt).toBe(anchorAt);
        } finally {
          await narrow.stop();
        }
      }));

    it.each([
      {
        surface: "cli",
        alreadyCaptured: false,
        removeFolder: false,
        interrupt: true
      },
      {
        surface: "cli",
        alreadyCaptured: false,
        removeFolder: false,
        liveOnlyCount: 50
      },
      { surface: "cli", alreadyCaptured: false, removeFolder: true },
      { surface: "cli", alreadyCaptured: true, removeFolder: false },
      { surface: "app", alreadyCaptured: false, removeFolder: false },
      { surface: "app", alreadyCaptured: true, removeFolder: false }
    ] as const)(
      "imports a bounded $surface prefix (already captured: $alreadyCaptured, removed Folder: $removeFolder, interrupted: $interrupt)",
      ({
        surface,
        alreadyCaptured,
        removeFolder,
        interrupt = false,
        liveOnlyCount = 0
      }) =>
        fixture(
          async ({
            client,
            home,
            cwd,
            file,
            capture,
            pass,
            retained,
            projected
          }) => {
            const older = line({
              index: 0,
              seconds: -1,
              text: "previous Conversation"
            });
            const olderReply = line({
              index: 1,
              seconds: -1,
              text: "historical reply",
              assistant: true
            });
            const newer = line({
              index: 2,
              seconds: 1,
              text: "live Conversation"
            });
            const olderBytes = Buffer.byteLength(older + olderReply);
            const completeBytes = olderBytes + Buffer.byteLength(newer);
            await writeFile(file, older + olderReply + newer + '{"partial":');
            if (alreadyCaptured) {
              expect(await pass(completeBytes)).toBe(true);
              expect(projected()).toEqual(["live Conversation"]);
            }
            if (removeFolder) await rm(cwd, { recursive: true });
            const consentId = randomUUID();
            let currentGrant: string | undefined = consentId;
            const runId = randomUUID();
            const sourceId = randomUUID();
            let source:
              | {
                  id: string;
                  runId: string;
                  state: string;
                  historicalCursorOffset: number;
                  registrationFrontierOffset: number;
                }
              | undefined;
            let admitted = false;
            const historical = {
              effectiveCapturePolicy: client.getEffectiveCapturePolicy,
              historicalImportAdmission: vi.fn(async () =>
                admitted
                  ? { admitted: true }
                  : { admitted: false, reason: "live_projection_pressure" }
              ),
              lookupHistoricalImportSource: vi.fn(async () => {
                if (!source)
                  throw new MemoryApiError("not found", { status: 404 });
                return { source };
              }),
              createHistoricalImportSource: vi.fn(async () => {
                source = {
                  id: sourceId,
                  runId,
                  state: "discovered",
                  historicalCursorOffset: 0,
                  registrationFrontierOffset: olderBytes
                };
                return { source };
              }),
              transitionHistoricalImportSource: vi.fn(
                async (_id: string, input: { state: string }) => {
                  source!.state = input.state;
                  return { source };
                }
              ),
              ingestHistoricalImportBatch: vi.fn(
                async (_id: string, input: { sourceOffset: number }) => {
                  // Simulate an expanded page ending inside the signed segment.
                  source!.historicalCursorOffset =
                    source!.historicalCursorOffset === 0
                      ? Buffer.byteLength(older)
                      : input.sourceOffset;
                  return {};
                }
              )
            };
            const folders = new Map<string, string>([[externalSessionId, cwd]]);
            // A late opt-in must still import the earlier messages even when
            // an entire page of newer Conversations began after connection.
            for (let index = 0; index < liveOnlyCount; index++) {
              const id = randomUUID();
              const liveFile = file.replace(externalSessionId, id);
              await mkdir(path.dirname(liveFile), { recursive: true });
              await writeFile(
                liveFile,
                line({ index: 0, seconds: 2, text: "live only" })
              );
              folders.set(id, cwd);
            }
            const discoverFolders = vi.fn(async () => folders);
            const adapter = createAntigravityHistoricalProviderAdapter({
              client: {
                ...client,
                ...historical
              } as unknown as MemoryApiClient,
              home,
              koedHome: home,
              surface,
              executablePath: "/not-executed/agy",
              env: {},
              // Reconnecting must not reinterpret a journaled turn as history.
              liveAfterMs:
                Date.parse(consentAt) + (alreadyCaptured ? 10_000 : 0),
              consentId,
              readConsentId: () => currentGrant,
              signal: new AbortController().signal,
              discoverFolders
            });
            const candidates = await adapter.discoverCandidates!();
            const [candidate] = candidates;
            expect(candidate).toMatchObject({
              sourceSessionId: externalSessionId,
              cwd: surface === "app" ? undefined : cwd
            });
            if (surface === "app")
              expect(discoverFolders).not.toHaveBeenCalled();
            const [selection] = adapter.selectCandidates(
              candidates,
              new Date()
            );
            expect(selection?.candidateId).toBe(externalSessionId);
            capture.paused = true;
            const paused = await adapter.processNextBatch({
              candidate,
              selection: selection!,
              runId
            });
            expect(paused.state).toBe("waiting");
            expect(historical.effectiveCapturePolicy).toHaveBeenCalledWith(
              expect.objectContaining({ requireUniformProjectCapture: "1" })
            );
            expect(historical.historicalImportAdmission).not.toHaveBeenCalled();
            expect(
              client.ensureConversationSourceArtifact
            ).toHaveBeenCalledTimes(alreadyCaptured ? 1 : 0);
            capture.paused = false;
            const denied = await adapter.processNextBatch({
              candidate,
              selection: selection!,
              runId
            });
            expect(denied.state).toBe("waiting");
            expect(
              client.ensureConversationSourceArtifact
            ).toHaveBeenCalledTimes(alreadyCaptured ? 1 : 0);
            expect(retained()).toBe(alreadyCaptured ? newer : "");

            admitted = true;
            let result = denied;
            if (interrupt) {
              // Freeze the historical range and register it. An unrelated
              // Project then pauses only the uniform historical policy.
              for (let i = 0; i < 2; i++)
                result = await adapter.processNextBatch({
                  candidate,
                  selection: result.selection,
                  runId
                });
              // The first batch is durable, but the importer has not yet
              // accumulated the complete prefix required for Projection.
              await client.appendConversationSourceSegment(
                result.selection.artifactId!,
                {
                  expectedProviderOffset: 0,
                  expectedProviderLine: 0,
                  sourceEndOffset: Buffer.byteLength(older),
                  sourceEndLine: 1,
                  plaintextSize: Buffer.byteLength(older),
                  plaintextDigest: createHash("sha256")
                    .update(older)
                    .digest("hex"),
                  bytesBase64: Buffer.from(older).toString("base64")
                }
              );
              historical.effectiveCapturePolicy.mockResolvedValueOnce({
                policy: {
                  captureState: "disabled",
                  visibility: "personal",
                  paused: false,
                  captureNotBefore: null
                }
              });
              expect(
                (
                  await adapter.processNextBatch({
                    candidate,
                    selection: result.selection,
                    runId
                  })
                ).state
              ).toBe("waiting");
              expect(await pass(completeBytes)).toBe(true);
              expect(projected()).toEqual(["live Conversation"]);
              expect(retained()).toBe(older + newer);
            }
            const separateHistory = alreadyCaptured || interrupt;
            for (
              let pass = 0;
              pass < 12 && result.state !== "completed";
              pass++
            ) {
              result = await adapter.processNextBatch({
                candidate,
                selection: result.selection,
                runId
              });
            }
            expect(result.state).toBe("completed");
            expect(
              client.ensureConversationSourceArtifact
            ).toHaveBeenCalledWith(
              expect.objectContaining({
                liveStartOffset: olderBytes,
                liveStartLine: 2,
                antigravityHistoryConsentId: consentId,
                ...(separateHistory
                  ? {
                      sourceComponentId: "history",
                      sourceComponentRole: "auxiliary",
                      parentSourceComponentId: "main"
                    }
                  : {})
              })
            );
            expect(client.appendConversationSourceSegment).toHaveBeenCalledWith(
              result.selection.artifactId,
              expect.objectContaining({
                sourceEndOffset: olderBytes,
                antigravityHistoryConsentId: consentId
              })
            );
            const page = {
              kind: "journal_range",
              antigravityPage: true,
              sourceOffset: olderBytes,
              antigravityHistoryConsentId: consentId
            };
            expect(
              historical.ingestHistoricalImportBatch.mock.calls
            ).toMatchObject([
              [sourceId, { ...page, expectedSourceOffset: 0 }],
              [
                sourceId,
                { ...page, expectedSourceOffset: Buffer.byteLength(older) }
              ]
            ]);
            expect(
              historical.createHistoricalImportSource
            ).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ maxFrontierOffset: olderBytes })
            );
            const journalBeforeImport =
              (interrupt ? older : "") + (separateHistory ? newer : "");
            expect(retained()).toBe(journalBeforeImport + older + olderReply);
            expect(projected()).toEqual(
              separateHistory ? ["live Conversation"] : []
            );

            currentGrant = undefined;
            await expect(adapter.discoverCandidates!()).rejects.toThrow(
              "antigravity_historical_consent_changed"
            );
            await pass(completeBytes);
            const historyArtifactId = result.selection.artifactId;
            const liveArtifact = (
              await client.lookupConversationSourceArtifact()
            ).artifact;
            expect(liveArtifact).toMatchObject({
              journalStartOffset: olderBytes,
              liveStartOffset: olderBytes,
              providerCursorOffset: completeBytes
            });
            expect(liveArtifact.id).not.toBe(historyArtifactId);
            expect(
              client.appendConversationSourceSegment.mock.calls.filter(
                ([id]) => id === liveArtifact.id
              )
            ).toEqual([
              [
                liveArtifact.id,
                expect.objectContaining({
                  bytesBase64: Buffer.from(newer).toString("base64")
                })
              ]
            ]);
            expect(
              (
                await client.lookupConversationSourceArtifact({
                  ...(separateHistory
                    ? { sourceComponentId: "history" }
                    : { earliestJournalStart: true })
                })
              ).artifact.id
            ).toBe(historyArtifactId);
            if (!separateHistory) {
              expect(
                client.createConversationSourceSuccessorGeneration
              ).toHaveBeenCalledOnce();
              const [parentId, input] =
                client.createConversationSourceSuccessorGeneration.mock
                  .calls[0]!;
              expect(parentId).toBe(historyArtifactId);
              expect(input.sourceRewrite).toMatchObject({
                journalStartOffset: olderBytes,
                liveStartOffset: olderBytes
              });
            }
            currentGrant = consentId;
            const [rescan] = adapter.selectCandidates([candidate!], new Date());
            const resumed = await adapter.processNextBatch({
              candidate,
              selection: rescan!,
              runId
            });
            expect(resumed).toMatchObject({
              state: "completed",
              selection: { artifactId: historyArtifactId }
            });
            expect(
              historical.ingestHistoricalImportBatch
            ).toHaveBeenCalledTimes(2);
            expect(retained()).toBe(
              journalBeforeImport +
                older +
                olderReply +
                (separateHistory ? "" : newer)
            );
            expect(projected()).toEqual(["live Conversation"]);
          },
          surface
        )
    );
    it.each([
      [
        "oversized",
        () =>
          Buffer.from(
            line({ index: 0, seconds: -2, text: "x".repeat(4 * 1024 * 1024) })
          ),
        "antigravity_transcript_record_too_large"
      ],
      [
        "invalid JSON",
        () => Buffer.from("{private text\n"),
        "antigravity_transcript_record_invalid"
      ],
      [
        "invalid UTF-8",
        () => Buffer.from([34, 255, 34, 10]),
        "antigravity_transcript_record_invalid"
      ]
    ] as const)(
      "skips a %s historical record and journals the next Conversation",
      (kind, badLine, diagnostic) =>
        fixture(async ({ client, home, cwd, file, retained }) => {
          const invalid = Buffer.concat([
            badLine(),
            Buffer.from(
              line({
                index: 1,
                seconds: 1,
                text: "valid tail",
                assistant: true
              })
            )
          ]);
          await writeFile(file, invalid);
          const folders = new Map([[externalSessionId, cwd]]);
          // Fill the entire limit with newer, ineligible files.
          if (kind === "invalid JSON") {
            while (folders.size < 50) {
              const id = randomUUID();
              const other = file.replace(externalSessionId, id);
              await mkdir(path.dirname(other), { recursive: true });
              await writeFile(other, invalid);
              folders.set(id, cwd);
            }
          }
          const nextId = randomUUID();
          folders.set(nextId, cwd);
          const nextFile = file.replace(externalSessionId, nextId);
          const next = line({
            index: 0,
            seconds: -3,
            text: "next Conversation"
          });
          await mkdir(path.dirname(nextFile), { recursive: true });
          await writeFile(nextFile, next);
          const adapter = createAntigravityHistoricalProviderAdapter({
            client: {
              ...client,
              effectiveCapturePolicy: client.getEffectiveCapturePolicy,
              historicalImportAdmission: async () =>
                retained()
                  ? { admitted: false, reason: "live_projection_pressure" }
                  : { admitted: true }
            } as unknown as MemoryApiClient,
            home,
            koedHome: home,
            executablePath: "/not-executed/agy",
            env: {},
            liveAfterMs: Date.parse(consentAt),
            consentId: "grant",
            readConsentId: () => "grant",
            signal: new AbortController().signal,
            discoverFolders: async () => folders
          });
          const onError = vi.fn();
          const coordinator = startHistoricalIngestionCoordinator({
            adapter,
            koedHome: home,
            retryMs: 1000,
            onError
          });
          try {
            await vi.waitFor(() => expect(retained()).toBe(next));
            expect(coordinator.selectionFor(externalSessionId)).toBeUndefined();
            expect(
              coordinator.snapshot().selections.map((s) => s.candidateId)
            ).toEqual([nextId]);
            expect(onError).toHaveBeenCalledTimes(folders.size - 1);
            expect(onError).toHaveBeenCalledWith(diagnostic);
          } finally {
            await coordinator.stop();
          }
        })
    );

    it("recovers a full live-only selection left unfinished by an earlier version", () =>
      fixture(async ({ client, home, cwd, file, retained }) => {
        const earlier = line({
          index: 0,
          seconds: -1,
          text: "eligible history"
        });
        await writeFile(file, earlier);
        const adapter = createAntigravityHistoricalProviderAdapter({
          client: {
            ...client,
            effectiveCapturePolicy: client.getEffectiveCapturePolicy,
            historicalImportAdmission: async () =>
              retained()
                ? { admitted: false, reason: "live_projection_pressure" }
                : { admitted: true }
          } as unknown as MemoryApiClient,
          home,
          koedHome: home,
          executablePath: "/not-executed/agy",
          env: {},
          liveAfterMs: Date.parse(consentAt),
          consentId: "grant",
          readConsentId: () => "grant",
          signal: new AbortController().signal,
          discoverFolders: async () => new Map([[externalSessionId, cwd]])
        });
        const state = path.join(home, "state");
        await mkdir(state, { recursive: true });
        await writeFile(
          path.join(state, "antigravity-historical-ingestion.json"),
          JSON.stringify({
            version: 1,
            selectionScope: "grant",
            selectionFrozen: true,
            runCompleted: false,
            selections: Array.from({ length: 50 }, () => ({
              aiClient: "antigravity",
              candidateId: randomUUID(),
              frontierOffset: 100,
              frontierLine: -1,
              latestActivityAt: new Date().toISOString(),
              terminalState: "skipped"
            }))
          })
        );
        const coordinator = startHistoricalIngestionCoordinator({
          adapter,
          koedHome: home,
          selectionScope: "grant",
          retryMs: 1000
        });
        try {
          await vi.waitFor(() => expect(retained()).toBe(earlier));
          expect(coordinator.snapshot().selections).toHaveLength(1);
          expect(coordinator.selectionFor(externalSessionId)).toBeDefined();
        } finally {
          await coordinator.stop();
        }
      }));

    it("rejects a historical Folder redirected after discovery", () =>
      fixture(async ({ client, cwd, file, home, retained }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: -1, text: "older turn" })
        );
        const consentId = randomUUID();
        const adapter = createAntigravityHistoricalProviderAdapter({
          client: {
            ...client,
            effectiveCapturePolicy: client.getEffectiveCapturePolicy,
            historicalImportAdmission: async () => ({ admitted: true })
          } as unknown as MemoryApiClient,
          home,
          koedHome: home,
          executablePath: "/not-executed/agy",
          env: {},
          liveAfterMs: Date.parse(consentAt),
          consentId,
          readConsentId: () => consentId,
          signal: new AbortController().signal,
          discoverFolders: async () => new Map([[externalSessionId, cwd]])
        });
        const [candidate] = await adapter.discoverCandidates!();
        const [selection] = adapter.selectCandidates([candidate!], new Date());
        const secondFolder = path.join(home, "elsewhere");
        await mkdir(secondFolder);
        await rm(cwd, { recursive: true });
        await symlink(secondFolder, cwd);
        await expect(adapter.discoverCandidates!()).resolves.toEqual([]);
        await expect(
          adapter.processNextBatch({ candidate, selection: selection! })
        ).resolves.toMatchObject({
          state: "skipped",
          diagnosticCode: "antigravity_historical_source_identity_changed"
        });
        expect(client.ensureConversationSourceArtifact).not.toHaveBeenCalled();
        expect(retained()).toBe("");
      }));
  }
);

describe.skipIf(process.platform === "win32")(
  "Antigravity live Capture pass",
  () => {
    it.each(["app", "cli"] as const)(
      "registers the Folder and Git Anchor observed at %s startup",
      (surface) =>
        fixture(async ({ home, koedHome, cwd, file, pass, client }) => {
          const env = {
            PATH: process.env.PATH,
            HOME: home,
            NODE_ENV: "test",
            KOED_HOME: koedHome
          };
          await ensureDeviceIdentity(resolveKoedServerPaths(env), {
            environment: env
          });
          execFileSync("git", ["init", "--initial-branch=main"], {
            cwd,
            stdio: "ignore"
          });
          execFileSync(
            "git",
            [
              "remote",
              "add",
              "origin",
              "https://example.test/antigravity/original.git"
            ],
            { cwd, stdio: "ignore" }
          );
          const startup = {
            conversationId: externalSessionId,
            cwd,
            workspacePaths: [cwd],
            transcriptPath: file,
            hookEventName: "SessionStart"
          };
          expect(
            await recordAntigravityCapture(
              koedHome,
              home,
              1,
              startup,
              surface,
              env
            )
          ).toBe(true);
          const folderObservation = readSourceFolderObservation(
            resolveKoedServerPaths(env),
            {
              sourceKind: surface === "app" ? "antigravity-app" : "antigravity",
              externalSessionId
            }
          );
          expect(folderObservation?.capturedPath).toBe(cwd);
          execFileSync(
            "git",
            [
              "remote",
              "set-url",
              "origin",
              "https://example.test/antigravity/changed.git"
            ],
            { cwd, stdio: "ignore" }
          );
          await writeFile(
            file,
            line({ index: 0, seconds: 1, text: "New Conversation" })
          );
          expect(await pass()).toBe(true);
          expect(
            client.ensureConversationSourceArtifact.mock.calls[0]?.[0]
          ).toMatchObject({
            sourceSession: {
              cwd,
              folderObservation,
              repositoryIdentity: {
                kind: "portable_repository",
                anchorDisplay: "example.test/antigravity/original"
              }
            }
          });
        }, surface)
    );

    it("captures a no-Folder App Conversation without assigning a synthetic path", () =>
      fixture(async ({ client, home, file, retained, projected }) => {
        const message = line({
          index: 0,
          seconds: 1,
          text: "outside a Folder"
        });
        await writeFile(file, message);
        await captureAntigravityTranscript({
          client: client as unknown as MemoryApiClient,
          home,
          koedHome: home,
          externalSessionId,
          surface: "app",
          observedTurn: await observeTurn(file),
          readConsent: () => ({ revision: 1, updatedAt: consentAt })
        });
        expect(
          client.ensureConversationSourceArtifact.mock.calls[0]?.[0]
        ).toMatchObject({ sourceSession: { cwd: undefined } });
        expect(retained()).toBe(message);
        expect(projected()).toEqual(["outside a Folder"]);
      }, "app"));

    it.each(["app", "cli"] as const)(
      "uses the newest Capture boundary across mounted %s Folders",
      (surface) =>
        fixture(async ({ client, home, cwd, file, retained, projected }) => {
          const other = path.join(home, "another-folder");
          const folders = [cwd, other].sort();
          const excluded = line({
            index: 0,
            seconds: 1,
            text: "during the secondary pause"
          });
          const admitted = line({
            index: 1,
            seconds: 3,
            text: "after the secondary pause"
          });
          const getEffectiveCapturePolicy = vi.fn(
            async ({ projectId }: { projectId?: string }) => ({
              policy: {
                captureState: "enabled",
                paused: false,
                visibility: "personal",
                captureNotBefore:
                  projectId === other
                    ? new Date(Date.parse(consentAt) + 2_000).toISOString()
                    : null
              }
            })
          );
          await writeFile(file, excluded + admitted);
          const run = (observedTurn: AntigravityObservedTurn | undefined) =>
            captureAntigravityTranscript({
              client: {
                ...client,
                getEffectiveCapturePolicy
              } as unknown as MemoryApiClient,
              home,
              koedHome: home,
              cwd,
              workspacePaths: folders,
              externalSessionId,
              surface,
              observedTurn,
              readConsent: () => ({ revision: 1, updatedAt: consentAt })
            });
          expect(
            await run(await observeTurn(file, Buffer.byteLength(excluded)))
          ).toBe(false);
          expect(await run(await observeTurn(file))).toBe(true);
          expect(
            client.ensureConversationSourceArtifact.mock.calls[0]?.[0]
          ).toMatchObject({
            sourceSession: {
              cwd,
              metadata: { antigravityWorkspacePaths: folders }
            }
          });
          expect(retained()).toBe(admitted);
          expect(projected()).toEqual(["after the secondary pause"]);
        }, surface)
    );

    it.each(["app", "cli"] as const)(
      "retains allowed %s mount changes in one Conversation and skips the denied interval",
      (surface) =>
        fixture(async ({ client, home, cwd, file, retained, projected }) => {
          const allowedFolder = path.join(home, "allowed");
          const deniedFolder = path.join(home, "denied");
          const allowedMounts = [cwd, allowedFolder].sort();
          const expandedMounts = [...allowedMounts, deniedFolder].sort();
          const getEffectiveCapturePolicy = vi.fn(
            async ({ projectId }: { projectId?: string }) => ({
              policy: {
                captureState:
                  projectId === deniedFolder ? "disabled" : "enabled",
                paused: false,
                visibility: "personal",
                captureNotBefore: null
              }
            })
          );
          const run = async (workspacePaths?: string[]) =>
            captureAntigravityTranscript({
              client: {
                ...client,
                getEffectiveCapturePolicy
              } as unknown as MemoryApiClient,
              home,
              koedHome: home,
              cwd,
              workspacePaths,
              externalSessionId,
              surface,
              observedTurn: await observeTurn(file),
              readConsent: () => ({ revision: 1, updatedAt: consentAt })
            });
          const turns = Array.from({ length: 4 }, (_, index) =>
            line({ index, seconds: index + 1, text: `turn ${index}` })
          );
          await writeFile(file, turns[0]!);
          expect(await run()).toBe(true);
          const original = (await client.lookupConversationSourceArtifact())
            .artifact;
          await appendFile(file, turns[1]!);
          expect(await run(allowedMounts)).toBe(true);
          const mounted = (await client.lookupConversationSourceArtifact())
            .artifact;
          expect(mounted).toMatchObject({
            sessionId: original.sessionId,
            sourceFingerprint: original.sourceFingerprint,
            journalStartOffset: Buffer.byteLength(turns[0]!),
            antigravityCaptureScope: { cwd, workspacePaths: allowedMounts }
          });
          await appendFile(file, turns[2]!);
          expect(await run(expandedMounts)).toBe(false);
          await appendFile(file, turns[3]!);
          expect(await run()).toBe(true);
          const resumed = (await client.lookupConversationSourceArtifact())
            .artifact;
          expect(resumed).toMatchObject({
            sessionId: original.sessionId,
            sourceFingerprint: original.sourceFingerprint,
            journalStartOffset: Buffer.byteLength(turns.slice(0, 3).join("")),
            antigravityCaptureScope: { cwd }
          });
          expect(client.ensureConversationSourceArtifact).toHaveBeenCalledTimes(
            1
          );
          expect(retained()).toBe(turns[0]! + turns[1]! + turns[3]!);
          expect(projected()).toEqual(["turn 0", "turn 1", "turn 3"]);
        }, surface)
    );

    it.each(["app", "cli"] as const)(
      "resumes %s live Capture at the frozen frontier even with unfinished history",
      (surface) =>
        fixture(
          async ({
            pass,
            file,
            client,
            retained,
            projected,
            registerHistoryFrontier
          }) => {
            const historical = line({
              index: 0,
              seconds: -10,
              text: "Earlier request"
            });
            const live = line({ index: 1, seconds: 2, text: "Live request" });
            registerHistoryFrontier(historical);
            await writeFile(file, historical + live);
            expect(await pass()).toBe(true);
            expect(
              client.createConversationSourceSuccessorGeneration
            ).toHaveBeenCalledOnce();
            expect(retained()).toBe(live);
            expect(projected()).toEqual(["Live request"]);
          },
          surface
        )
    );
    it("only captures App records covered by the completed-turn observation", () =>
      fixture(async ({ pass, file, client, projected }) => {
        const before = line({
          index: 0,
          seconds: -10,
          text: "Before connection"
        });
        const first = line({ index: 1, seconds: 2, text: "Completed turn" });
        const next = line({ index: 2, seconds: 3, text: "Later turn" });
        await writeFile(file, before + first + next);
        const completedOffset = Buffer.byteLength(before + first);
        expect(await pass(completedOffset)).toBe(true);
        const completionRecords = () =>
          client.createConversationItems.mock.calls
            .flatMap(([{ items }]) => items)
            .filter(
              ({ sourceEventType }) =>
                sourceEventType === antigravityTurnCompletionEvent
            );
        expect(completionRecords()).toHaveLength(0);
        expect(await pass(completedOffset)).toBe(false);
        expect(completionRecords()).toMatchObject([
          {
            externalTurnId: "step:1",
            externalItemId: "turn-complete:1:1",
            observationComponent: "control",
            rawJson: { type: antigravityTurnCompletionEvent, role: "system" }
          }
        ]);
        expect(projected()).toEqual(["Completed turn"]);
        expect(
          client.ensureConversationSourceArtifact.mock.calls[0]?.[0]
        ).toMatchObject({
          sourceKind: "antigravity-app",
          artifactFormat: "antigravity_app_transcript_jsonl",
          sourceSession: { sourceRuntime: "antigravity-app" }
        });
        expect(await pass(Buffer.byteLength(before + first + next))).toBe(true);
        expect(projected()).toEqual(["Completed turn", "Later turn"]);
      }, "app"));
    it("does not fill an unobserved App turn when the registered scope returns", () =>
      fixture(async ({ pass, file, retained, projected, client }) => {
        const first = line({
          index: 0,
          seconds: 1,
          text: "first allowed turn"
        });
        const missing = line({
          index: 1,
          seconds: 2,
          text: "turn in another scope"
        });
        const last = line({ index: 2, seconds: 3, text: "later allowed turn" });
        await writeFile(file, first + missing + last);
        expect(await pass(Buffer.byteLength(first))).toBe(true);
        expect(await pass()).toBe(true);
        expect(retained()).toBe(first + last);
        expect(projected()).toEqual([
          "first allowed turn",
          "later allowed turn"
        ]);
        expect(
          client.createConversationSourceSuccessorGeneration
        ).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            sourceRewrite: {
              kind: "antigravity_app_capture_resume",
              journalStartOffset: Buffer.byteLength(first + missing),
              liveStartOffset: Buffer.byteLength(first + missing),
              journalStartLine: 2,
              liveStartLine: 2,
              currentSourceLength: Buffer.byteLength(first + missing + last),
              prefixDigest: expect.any(String) as string
            }
          })
        );
      }, "app"));

    it("refuses changed public bytes from a queued App turn", () =>
      fixture(async ({ file, pass, retained, client }) => {
        const original = line({ index: 0, seconds: 1, text: "synthetic A" });
        await writeFile(file, original);
        const originalObservation = await observeTurn(file);
        expect(originalObservation).toBeDefined();
        await writeFile(file, original.replace("synthetic A", "synthetic B"));
        expect(await pass(undefined, originalObservation)).toBe(false);
        expect(retained()).toBe("");
        expect(client.ensureConversationSourceArtifact).not.toHaveBeenCalled();
      }, "app"));

    it.each(["app", "cli"] as const)(
      "drains queued %s turns in native order after a watcher restart",
      (surface) =>
        fixture(async ({ file, home, cwd, client, projected, retained }) => {
          const first = line({
            index: 0,
            seconds: 1,
            text: "older observed turn"
          });
          const unobserved = line({
            index: 1,
            seconds: 2,
            text: "unobserved turn"
          });
          const later = line({
            index: 2,
            seconds: 3,
            text: "later observed turn"
          });
          const koedHome = path.join(home, "koed-runtime");
          const secondary = path.join(home, "secondary-folder");
          await mkdir(secondary);
          await writeFile(file, first);
          const payload = {
            conversationId: externalSessionId,
            cwd,
            workspacePaths: [cwd, secondary],
            transcriptPath: await realpath(file),
            hookEventName: "Stop",
            fullyIdle: true
          };
          expect(
            await recordObservedStop(koedHome, home, 1, payload, surface)
          ).toBe(true);
          await appendFile(file, unobserved);
          if (surface === "cli") {
            expect(
              await recordObservedStop(
                koedHome,
                home,
                1,
                { ...payload, workspacePaths: [cwd] },
                surface
              )
            ).toBe(true);
          }
          await appendFile(file, later);
          expect(
            await recordObservedStop(koedHome, home, 1, payload, surface)
          ).toBe(true);
          const onError = vi.fn();
          const list = vi
            .spyOn(
              antigravitySessionList,
              "listAntigravitySessionFolderMetadata"
            )
            .mockResolvedValue(
              new Map([
                [externalSessionId, { cwd, additionalDirectories: [secondary] }]
              ])
            );
          const watcher = await startAntigravityTranscriptWatcher({
            client: client as unknown as MemoryApiClient,
            executablePath: "/unused/app",
            koedHome,
            home,
            env: {},
            surface,
            readConsent: () => ({ revision: 1, updatedAt: consentAt }),
            onError
          });
          try {
            for (let iteration = 0; iteration < 5; iteration++)
              await watcher.scanNow();
            expect(retained()).toBe(first + later);
            expect(projected()).toEqual([
              "older observed turn",
              "later observed turn"
            ]);
            expect(
              client.createConversationItems.mock.calls
                .flatMap(([{ items }]) => items)
                .filter(
                  ({ sourceEventType }) =>
                    sourceEventType === antigravityTurnCompletionEvent
                )
                .map(({ externalItemId }) => externalItemId)
            ).toEqual(["turn-complete:0:0", "turn-complete:2:2"]);
            expect(list).toHaveBeenCalledTimes(surface === "cli" ? 1 : 0);
            expect(onError).not.toHaveBeenCalled();
          } finally {
            await watcher.stop();
            list.mockRestore();
          }
        }, surface)
    );

    it("captures the oldest turn even when its signal is past the first 256 queue entries", () =>
      fixture(async ({ file, home, koedHome, cwd, client, retained }) => {
        const first = line({ index: 0, seconds: 1, text: "older queued turn" });
        const later = line({ index: 1, seconds: 2, text: "later queued turn" });
        await writeFile(file, first + later);
        const directory = path.join(
          koedHome,
          "runtime",
          "antigravity-app-capture"
        );
        await mkdir(directory, { recursive: true });
        const signal = {
          scopeVersion: 1,
          sessionId: externalSessionId,
          cwd,
          revision: 1,
          turn: await observeTurn(file)
        };
        for (let index = 0; index < 257; index++)
          await writeFile(
            path.join(directory, `${randomUUID()}.json`),
            JSON.stringify(signal)
          );
        // Replace the last entry in the filesystem's order without changing the listing.
        let last: string | undefined;
        for await (const entry of await opendir(directory)) last = entry.name;
        await writeFile(
          path.join(directory, last!),
          JSON.stringify({
            ...signal,
            turn: await observeTurn(file, Buffer.byteLength(first))
          })
        );
        const onError = vi.fn();
        const watcher = await startAntigravityTranscriptWatcher({
          client: client as unknown as MemoryApiClient,
          executablePath: "/unused/app",
          koedHome,
          home,
          env: {},
          surface: "app",
          readConsent: () => ({ revision: 1, updatedAt: consentAt }),
          onError
        });
        try {
          await watcher.scanNow();
          expect(retained()).toBe(first);
          for (let iteration = 0; iteration < 4; iteration++)
            await watcher.scanNow();
          expect(retained()).toBe(first + later);
          expect(onError).not.toHaveBeenCalled();
        } finally {
          await watcher.stop();
        }
      }, "app"));

    it("keeps recent unassociated CLI signals but retires stale ones after native discovery", () =>
      fixture(async ({ home, koedHome, cwd, file, client }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: 1, text: "New Conversation" })
        );
        const stop = {
          conversationId: externalSessionId,
          cwd,
          workspacePaths: [cwd],
          transcriptPath: file,
          hookEventName: "Stop",
          fullyIdle: true
        };
        expect(await recordObservedStop(koedHome, home, 1, stop, "cli")).toBe(
          true
        );
        expect(
          await recordAntigravityCapture(koedHome, home, 1, stop, "cli")
        ).toBe(true);
        const [stale, recent] = await listAntigravityCaptureSignals(
          koedHome,
          "cli"
        );
        const older = new Date(Date.now() - 180_000);
        await utimes(stale!, older, older);
        const list = vi
          .spyOn(antigravitySessionList, "listAntigravitySessionFolderMetadata")
          .mockResolvedValue(new Map());
        const watcher = await startAntigravityTranscriptWatcher({
          client: client as unknown as MemoryApiClient,
          executablePath: "/unused/cli",
          koedHome,
          home,
          env: {},
          readConsent: () => ({ revision: 1, updatedAt: consentAt }),
          onError: vi.fn()
        });
        try {
          await watcher.scanNow();
          await expect(
            listAntigravityCaptureSignals(koedHome, "cli")
          ).resolves.toEqual([recent]);
          expect(
            client.ensureConversationSourceArtifact
          ).not.toHaveBeenCalled();
        } finally {
          await watcher.stop();
          list.mockRestore();
        }
      }));

    it.each([false, true])(
      "only journals exact observed CLI bytes (rewritten: %s)",
      (rewritten) =>
        fixture(async ({ pass, file, client, projected }) => {
          const first =
            line({ index: 0, seconds: 2, text: "observed user" }) +
            line({
              index: 1,
              seconds: 3,
              text: "observed reply",
              assistant: true
            });
          const next = line({ index: 2, seconds: 4, text: "newer turn" });
          await writeFile(file, first);
          const stop = await observeTurn(file);
          expect(stop).toBeDefined();
          await appendFile(file, next);
          const completions = () =>
            client.createConversationItems.mock.calls
              .flatMap(([{ items }]) => items)
              .filter(
                ({ sourceEventType }) =>
                  sourceEventType === antigravityTurnCompletionEvent
              );
          if (rewritten)
            await writeFile(
              file,
              first.replace("observed reply", "modified reply") + next
            );
          expect(await pass(undefined, stop)).toBe(!rewritten);
          if (!rewritten) expect(await pass(undefined, stop)).toBe(false);
          expect(completions()).toMatchObject(
            rewritten
              ? []
              : [
                  {
                    externalTurnId: "step:0",
                    externalItemId: "turn-complete:0:1",
                    sourceKind: "antigravity",
                    observationComponent: "control"
                  }
                ]
          );
          expect(projected()).toEqual(
            rewritten ? [] : ["observed user", "observed reply"]
          );
        })
    );
    it("captures only newly eligible complete records and does not reread when disconnected", () =>
      fixture(async ({ pass, file, capture, client, retained, projected }) => {
        const first = line({
          index: 0,
          seconds: -10,
          text: "Before connection"
        });
        const second = line({ index: 1, seconds: 2, text: "After connection" });
        const third = line({
          index: 2,
          seconds: 3,
          text: "Visible reply",
          assistant: true
        });
        await writeFile(file, first + second + third.slice(0, -3));
        capture.connected = false;
        expect(await pass()).toBe(false);
        expect(client.lookupConversationSourceArtifact).not.toHaveBeenCalled();
        capture.connected = true;
        expect(await pass()).toBe(false);
        expect(retained()).toBe("");
        await appendFile(file, third.slice(-3));
        expect(await pass()).toBe(true);
        expect(client.ensureConversationSourceArtifact).toHaveBeenCalledWith(
          expect.objectContaining({
            journalStartOffset: Buffer.byteLength(first),
            journalStartLine: 1
          })
        );
        expect(await pass()).toBe(false);
        expect(retained()).toBe(second + third);
        expect(projected()).toEqual(["After connection", "Visible reply"]);
      }));

    it("does not fill a Pause gap and uses the original bytes for prior evidence", () =>
      fixture(async ({ pass, file, capture, client, retained, projected }) => {
        const first = line({ index: 0, seconds: 2, text: "Before pause" });
        const skipped = line({ index: 1, seconds: 4, text: "While paused" });
        const next = line({ index: 2, seconds: 8, text: "After pause" });
        await writeFile(file, first);
        expect(await pass()).toBe(true);
        capture.paused = true;
        await appendFile(file, skipped);
        expect(await pass()).toBe(false);
        capture.paused = false;
        capture.captureNotBefore = new Date(
          Date.parse(consentAt) + 6_000
        ).toISOString();
        await appendFile(file, next);
        expect(await pass()).toBe(true);
        expect(client.finalizeConversationSourceArtifact).toHaveBeenCalledTimes(
          1
        );
        const successor =
          client.createConversationSourceSuccessorGeneration.mock.calls[0]?.[1];
        expect(successor?.sourceRewrite).toMatchObject({
          kind: "antigravity_capture_resume",
          journalStartOffset: Buffer.byteLength(first + skipped),
          liveStartLine: 2
        });
        expect(retained()).toBe(first + next);
        expect(projected()).toEqual(["Before pause", "After pause"]);
      }));

    it("continues an externally finalized completed journal at the next native turn", () =>
      fixture(async ({ pass, file, client, retained, projected }) => {
        const first = line({ index: 0, seconds: 2, text: "Shared turn" });
        const next = line({
          index: 1,
          seconds: 3,
          text: "Continuing the same Conversation"
        });
        await writeFile(file, first);
        expect(await pass()).toBe(true);
        const { artifact: previous } =
          await client.finalizeConversationSourceArtifact();
        await appendFile(file, next);
        expect(await pass()).toBe(true);
        const [parentId, successor] =
          client.createConversationSourceSuccessorGeneration.mock.calls[0]!;
        expect(parentId).toBe(previous?.id);
        expect(successor.expectedParentClosureHash).toBe(previous?.closureHash);
        expect(successor.sourceRewrite.journalStartOffset).toBe(
          Buffer.byteLength(first)
        );
        expect(
          client.finalizeConversationSourceArtifact
        ).toHaveBeenCalledOnce();
        expect(retained()).toBe(first + next);
        expect(projected()).toEqual([
          "Shared turn",
          "Continuing the same Conversation"
        ]);
      }));

    it("replays the verified segment after Projection failure without appending again", () =>
      fixture(async ({ pass, file, client }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: 2, text: "A durable request" })
        );
        const turn = await observeTurn(file);
        expect(turn).toBeDefined();
        client.projectConversationItems.mockRejectedValueOnce(
          new Error("test interruption")
        );
        await expect(pass()).rejects.toThrow("test interruption");
        expect(client.advanceConversationSourceCursor).not.toHaveBeenCalled();
        expect(await pass()).toBe(true);
        expect(client.appendConversationSourceSegment).toHaveBeenCalledTimes(1);
        expect(
          client.appendConversationSourceSegment.mock.calls[0]?.[1]
        ).toMatchObject({
          antigravityCompletedTurn: turn
        });
        expect(client.createConversationItems.mock.calls[0]).toEqual(
          client.createConversationItems.mock.calls[1]
        );
        expect(client.advanceConversationSourceCursor).toHaveBeenCalledTimes(1);
      }));

    it("keeps an interrupted turn under its blocked Folder when a later turn removes it", () =>
      fixture(async ({ client, home, cwd, file, projected }) => {
        const secondary = path.join(home, "old-mount");
        const run = async (workspacePaths?: string[]) =>
          captureAntigravityTranscript({
            client: client as unknown as MemoryApiClient,
            home,
            koedHome: home,
            cwd,
            workspacePaths,
            externalSessionId,
            observedTurn: await observeTurn(file),
            readConsent: () => ({ revision: 1, updatedAt: consentAt })
          });
        await writeFile(
          file,
          line({ index: 0, seconds: 1, text: "Blocked request" })
        );
        client.createConversationItems.mockRejectedValueOnce(
          new Error("interrupted")
        );
        await expect(run([secondary, cwd].sort())).rejects.toThrow(
          "interrupted"
        );
        client.createConversationItems.mockClear();
        const allowed = await client.getEffectiveCapturePolicy();
        client.getEffectiveCapturePolicy.mockImplementation(
          async (scope?: { projectId?: string }) =>
            scope?.projectId === secondary
              ? { policy: { ...allowed.policy, paused: true } }
              : allowed
        );
        await appendFile(
          file,
          line({ index: 1, seconds: 2, text: "Later request" })
        );
        expect(await run()).toBe(true);
        expect(projected()).toEqual(["Later request"]);
        expect(client.advanceConversationSourceCursor).toHaveBeenCalledOnce();
      }));

    it("recovers an interrupted mounted generation before advancing to a new scope", () =>
      fixture(async ({ client, file, home, cwd, projected, retained }) => {
        const secondary = path.join(home, "old-mount");
        const first = line({ index: 0, seconds: 1, text: "Mounted request" });
        const next = line({ index: 1, seconds: 2, text: "Later request" });
        const run = async (workspacePaths?: string[]) =>
          captureAntigravityTranscript({
            client: client as unknown as MemoryApiClient,
            home,
            koedHome: home,
            cwd,
            workspacePaths,
            externalSessionId,
            observedTurn: await observeTurn(file),
            readConsent: () => ({ revision: 1, updatedAt: consentAt })
          });
        await writeFile(file, first);
        client.projectConversationItems.mockRejectedValueOnce(
          new Error("interrupted")
        );
        await expect(run([secondary, cwd].sort())).rejects.toThrow(
          "interrupted"
        );
        await appendFile(file, next);
        expect(await run()).toBe(true);
        expect(
          client.createConversationSourceSuccessorGeneration
        ).not.toHaveBeenCalled();
        expect(retained()).toBe(first);
        expect(await run()).toBe(true);
        expect(
          client.createConversationSourceSuccessorGeneration
        ).toHaveBeenCalledTimes(1);
        expect(projected()).toEqual([
          "Mounted request",
          "Mounted request",
          "Later request"
        ]);
        expect(retained()).toBe(first + next);
      }));

    it("does not reconnect a post-boundary reply to a pre-boundary request", () =>
      fixture(async ({ pass, file, capture, projected }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: 2, text: "Request before cutover" })
        );
        expect(await pass()).toBe(true);
        capture.captureNotBefore = new Date(
          Date.parse(consentAt) + 3_000
        ).toISOString();
        await appendFile(
          file,
          line({
            index: 1,
            seconds: 5,
            text: "Reply across cutover",
            assistant: true
          })
        );
        expect(await pass()).toBe(false);
        expect(projected()).toEqual(["Request before cutover"]);
      }));

    it("stops when consent is revoked during a policy check", () =>
      fixture(async ({ pass, file, client, capture }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: 2, text: "Revoked request" })
        );
        client.getEffectiveCapturePolicy.mockImplementationOnce(async () => {
          capture.connected = false;
          return {
            policy: {
              captureState: "enabled",
              paused: false,
              visibility: "personal",
              captureNotBefore: null
            }
          };
        });
        await expect(pass()).rejects.toThrow(
          "antigravity_capture_consent_changed"
        );
        expect(client.ensureConversationSourceArtifact).not.toHaveBeenCalled();
        expect(client.appendConversationSourceSegment).not.toHaveBeenCalled();
      }));

    it("does not append if recorded transcript bytes change", () =>
      fixture(async ({ pass, file, client }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: 2, text: "Original bytes" })
        );
        expect(await pass()).toBe(true);
        const first = await readFile(file, "utf8");
        await writeFile(
          file,
          first.replace("Original", "Replaced") +
            line({ index: 1, seconds: 4, text: "Later bytes" })
        );
        await expect(pass()).rejects.toThrow(
          "antigravity_transcript_covered_prefix_changed"
        );
        expect(client.appendConversationSourceSegment).toHaveBeenCalledTimes(1);
      }));
  }
);
