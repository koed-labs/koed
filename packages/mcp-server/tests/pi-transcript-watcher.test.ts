import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import {
  ensureDeviceIdentity,
  resolveKoedServerPaths,
  readSourceFolderObservation,
  readSourceRepositoryIdentity
} from "@koed-labs/server";
import { normalizeGitRemoteUrl } from "@koed-labs/shared";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MemoryApiClient, MemoryApiError } from "../src/index.js";
import {
  piHistoryLookup,
  piSourceFingerprint,
  processPiTranscriptSignal,
  startPiTranscriptWatcher
} from "../src/pi-transcript-watcher.js";
import { createPiHistoricalProviderAdapter } from "../src/pi-historical-import.js";
import { startLocalAiRuntime } from "../src/local-runtime-server.js";
import { readLocalRuntimeRegistration } from "../src/local-runtime-protocol.js";
import { resolveCaptureFolderObservation } from "../src/capture-repository-context.js";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const appendPaddingRecords = (
  target: string,
  minimumBytes = 17 * 1024 * 1024
): number => {
  const recordsPerChunk = 256 * 1024;
  const chunk = "{}\n".repeat(recordsPerChunk);
  let bytes = 0;
  let lines = 0;
  while (bytes <= minimumBytes) {
    fs.appendFileSync(target, chunk);
    bytes += Buffer.byteLength(chunk);
    lines += recordsPerChunk;
  }
  return lines;
};

describe("Pi transcript watcher", () => {
  it.each([
    { checkout: "root", futureOnly: false },
    { checkout: "subdirectory", futureOnly: false },
    { checkout: "worktree-one", futureOnly: false },
    { checkout: "worktree-two", futureOnly: false },
    { checkout: "non-git", futureOnly: false },
    { checkout: "unavailable", futureOnly: false },
    { checkout: "root", futureOnly: true },
    { checkout: "root", futureOnly: false, first: "history" },
    { checkout: "root", futureOnly: false, first: "restored" },
    { checkout: "root", futureOnly: false, first: "registered copy" },
    { checkout: "root", futureOnly: false, first: "recovering journal" },
    { checkout: "root", futureOnly: false, first: "not selected" },
    { checkout: "root", futureOnly: false, first: "live" },
    { checkout: "root", futureOnly: false, first: "skipped duplicate" },
    { checkout: "root", futureOnly: false, newOnly: true },
    { checkout: "root", futureOnly: false, pendingFork: true }
  ])(
    "preserves shared assignments and durable replay (%j)",
    async ({ checkout, futureOnly, pendingFork, newOnly, first }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-watch-"));
      temporaryDirectories.push(root);
      const sessions = path.join(root, "sessions");
      fs.mkdirSync(sessions, { recursive: true });
      const sourceSessionId = randomUUID();
      const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
      const repo = path.join(root, "repository");
      fs.mkdirSync(repo);
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
      git("init");
      git(
        "remote",
        "add",
        "origin",
        "https://example.test/team/pi-capture.git"
      );
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Fixture"
      );
      fs.mkdirSync(path.join(repo, "subdirectory"));
      const worktree = path.join(root, checkout);
      if (checkout.startsWith("worktree"))
        git("worktree", "add", "-b", checkout, worktree);
      if (checkout === "non-git") fs.mkdirSync(worktree);
      const cwd =
        checkout === "root"
          ? repo
          : checkout === "subdirectory"
            ? path.join(repo, checkout)
            : worktree;
      const registrations: Record<string, unknown>[] = [];
      const preconsent = line({
        type: "session",
        version: 3,
        id: sourceSessionId,
        cwd,
        ...(pendingFork
          ? { parentSession: path.join(sessions, "parent.jsonl") }
          : {})
      });
      fs.writeFileSync(
        transcriptPath,
        preconsent +
          line({
            type: "message",
            id: "user-1",
            parentId: null,
            timestamp: "2026-04-01T00:00:00.000Z",
            message: { role: "user", content: "Remember Pi" }
          })
      );

      let artifact: Record<string, unknown> | null = null;
      let cursor: Record<string, unknown> | null = null;
      const segments: Array<Record<string, unknown>> = [];
      const segmentContent = new Map<string, string>();
      const uploaded: Buffer[] = [];
      const listedAfterOffsets: number[] = [];
      const createdExternalItemIds: string[] = [];
      let captureEnabled = true;
      let failSuccessor = futureOnly;
      const client = {
        async lookupConversationSourceArtifact() {
          if (!artifact) throw new MemoryApiError("not found", { status: 404 });
          return { artifact };
        },
        async getEffectiveCapturePolicy() {
          return {
            policy: { captureState: captureEnabled ? "enabled" : "disabled" }
          };
        },
        async ensureConversationSourceArtifact(input: Record<string, unknown>) {
          registrations.push(input);
          if (artifact) return { artifact };
          artifact = {
            id: randomUUID(),
            sourceGenerationId: randomUUID(),
            sessionId: randomUUID(),
            providerCursorOffset: input.journalStartOffset,
            providerCursorLine: input.journalStartLine,
            journalStartOffset: input.journalStartOffset,
            journalStartLine: input.journalStartLine,
            liveStartOffset: input.liveStartOffset,
            liveStartLine: input.liveStartLine,
            sourceFingerprint: input.sourceFingerprint
          };
          return { artifact };
        },
        async appendConversationSourceSegment(
          artifactId: string,
          input: Record<string, unknown>
        ) {
          const bytes = Buffer.from(String(input.bytesBase64), "base64");
          uploaded.push(bytes);
          const segment = {
            id: randomUUID(),
            segmentIndex: segments.length,
            sourceStartOffset: input.expectedProviderOffset,
            sourceEndOffset: input.sourceEndOffset,
            sourceStartLine: input.expectedProviderLine,
            sourceEndLine: input.sourceEndLine,
            plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
            plaintextSize: bytes.length
          };
          segments.push(segment);
          segmentContent.set(segment.id, String(input.bytesBase64));
          artifact = {
            ...artifact,
            id: artifactId,
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine
          };
          return { artifact };
        },
        async finalizeConversationSourceArtifact() {
          if (artifact?.closureHash) throw new Error("closure already signed");
          artifact = { ...artifact, closureHash: "a".repeat(64) };
          return { artifact };
        },
        async createConversationSourceSuccessorGeneration(
          _id: string,
          input: Record<string, unknown>
        ) {
          if (failSuccessor) {
            failSuccessor = false;
            throw new Error("interrupted successor creation");
          }
          const rewrite = input.sourceRewrite as Record<string, unknown>;
          artifact = {
            ...artifact,
            id: randomUUID(),
            sourceGenerationId: input.sourceGenerationId,
            closureHash: undefined,
            providerCursorOffset: rewrite.journalStartOffset,
            providerCursorLine: rewrite.journalStartLine,
            journalStartOffset: rewrite.journalStartOffset,
            liveStartOffset: rewrite.liveStartOffset,
            liveStartLine: rewrite.liveStartLine
          };
          cursor = null;
          segments.length = 0;
          return { artifact };
        },
        async listConversationSourceSegments(
          _artifactId: string,
          input: { afterOffset: number; limit: number }
        ) {
          listedAfterOffsets.push(input.afterOffset);
          return {
            segments: segments
              .filter(
                (segment) => Number(segment.sourceEndOffset) > input.afterOffset
              )
              .slice(0, input.limit)
          };
        },
        async getConversationSourceSegmentContent(
          _artifactId: string,
          segmentId: string
        ) {
          return { bytesBase64: segmentContent.get(segmentId) };
        },
        async getConversationSourceCursor() {
          return { cursor };
        },
        async createConversationItems(input: {
          items: Array<Record<string, unknown>>;
        }) {
          createdExternalItemIds.push(
            ...input.items.map((item) => String(item.externalItemId))
          );
          return {
            items: input.items.map((item) => ({ ...item, id: randomUUID() }))
          };
        },
        async projectConversationItems() {
          return {};
        },
        async advanceConversationSourceCursor(
          _artifactId: string,
          input: Record<string, unknown>
        ) {
          cursor = {
            sourceOffset: input.sourceOffset,
            sourceLine: input.sourceLine,
            parserState: input.parserState
          };
          return { cursor };
        }
      } as unknown as MemoryApiClient;
      const env = {
        NODE_ENV: "test",
        KOED_HOME: path.join(root, "koed"),
        PI_CODING_AGENT_DIR: path.join(root, "pi"),
        PI_CODING_AGENT_SESSION_DIR: sessions,
        MEMORY_PI_TRANSCRIPT_MAX_BYTES_PER_BATCH: "1024",
        KOED_HEADLESS_FUTURE_CAPTURE_ONLY: futureOnly ? "1" : "0",
        MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: newOnly ? "none" : "all"
      };
      const state = {
        version: 1 as const,
        activatedAt: "1970-01-01T00:00:00.000Z",
        baselines:
          futureOnly || newOnly
            ? {
                [fs.realpathSync(transcriptPath)]: Buffer.byteLength(preconsent)
              }
            : {}
      };
      const signal = { sourceSessionId, transcriptPath, cwd };
      if (first) {
        state.activatedAt = new Date(
          fs.statSync(transcriptPath).birthtimeMs + 1000
        ).toISOString();
        const frontierOffset = Buffer.byteLength(preconsent);
        const selectionFor = () => ({
          candidateId: sourceSessionId,
          aiClient: "pi",
          adapterState: { projectId: cwd },
          latestActivityAt: state.activatedAt,
          frontierOffset,
          frontierLine: 1
        });
        const [selected] = createPiHistoricalProviderAdapter({
          client,
          env
        }).selectCandidates(
          [
            {
              sourceSessionId,
              transcriptPath: fs.realpathSync(transcriptPath),
              cwd,
              latestActivityAt: state.activatedAt,
              frontierOffset,
              frontierLine: 1
            }
          ],
          new Date(state.activatedAt)
        );
        expect(selected).toBeDefined();
        let liveSelection = selected;
        if (first === "live" || first === "skipped duplicate") {
          // A copy under the second root has the same Session header, but
          // must not claim the selected transcript's immutable artifact.
          const duplicate = path.join(
            env.PI_CODING_AGENT_DIR,
            "sessions",
            "copy.jsonl"
          );
          fs.mkdirSync(path.dirname(duplicate), { recursive: true });
          fs.writeFileSync(
            duplicate,
            fs.readFileSync(transcriptPath, "utf8").replace("user-1", "copy-1")
          );
          // A duplicate created after activation still belongs to the frozen Session.
          const laterCopy = {
            ...state,
            activatedAt: "1970-01-01T00:00:00.000Z",
            baselines: {}
          };
          await processPiTranscriptSignal(
            client,
            laterCopy,
            { ...signal, transcriptPath: duplicate },
            env,
            () => selected,
            true
          );
          expect(laterCopy.baselines).toEqual({});
          expect(registrations).toEqual([]);
          expect(createdExternalItemIds).toEqual([]);
          state.activatedAt = new Date(
            fs.statSync(duplicate).birthtimeMs + 1000
          ).toISOString();
          await expect(
            processPiTranscriptSignal(
              client,
              state,
              signal,
              env,
              selectionFor,
              true
            )
          ).rejects.toThrow("pi_session_ambiguous_history_source");
          await processPiTranscriptSignal(
            client,
            state,
            { ...signal, transcriptPath: duplicate },
            env,
            () => selected,
            true
          );
          const skipped = await createPiHistoricalProviderAdapter({
            client,
            env
          }).processNextBatch({
            candidate: {
              sourceSessionId,
              transcriptPath: fs.realpathSync(duplicate),
              cwd,
              latestActivityAt: state.activatedAt,
              frontierOffset,
              frontierLine: 1
            },
            selection: selected!
          });
          expect(skipped).toMatchObject({
            state: "skipped",
            diagnosticCode: "pi_historical_source_identity_changed"
          });
          if (first === "skipped duplicate") {
            liveSelection = {
              ...skipped.selection,
              terminalState: "skipped",
              terminalReason: skipped.diagnosticCode
            };
            await processPiTranscriptSignal(
              client,
              state,
              { ...signal, transcriptPath: duplicate },
              env,
              () => liveSelection,
              true
            );
            expect(state.baselines[fs.realpathSync(duplicate)]).toBeUndefined();
          }
          const replacement = structuredClone(state);
          await processPiTranscriptSignal(
            client,
            replacement,
            { ...signal, transcriptPath: duplicate },
            env,
            () => selected
          );
          expect(replacement.baselines[fs.realpathSync(duplicate)]).toBe(
            fs.statSync(duplicate).size
          );
          expect(registrations).toEqual([]);
          expect(createdExternalItemIds).toEqual([]);
          await expect(
            processPiTranscriptSignal(client, state, signal, env, () => ({
              ...selected!,
              frontierOffset: frontierOffset - 1
            }))
          ).rejects.toThrow("pi_session_invalid_history_boundary");
          expect(
            state.baselines[fs.realpathSync(transcriptPath)]
          ).toBeUndefined();
          for (const override of [
            { KOED_HEADLESS_FUTURE_CAPTURE_ONLY: "1" },
            { MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS: "none" }
          ]) {
            await processPiTranscriptSignal(
              client,
              structuredClone(state),
              signal,
              { ...env, ...override },
              selectionFor
            );
          }
          await processPiTranscriptSignal(
            client,
            structuredClone(state),
            signal,
            env,
            () => ({ ...selectionFor(), adapterState: { projectId: "/other" } })
          );
          await processPiTranscriptSignal(
            client,
            {
              ...state,
              baselines: {
                [fs.realpathSync(transcriptPath)]:
                  fs.statSync(transcriptPath).size
              }
            },
            signal,
            env,
            selectionFor
          );
          expect(registrations).toEqual([]);
          expect(createdExternalItemIds).toEqual([]);
        }
        let frozen = false;
        const recovering = piHistoryLookup({
          selectionFor: () =>
            frozen && first === "restored" ? selected : undefined,
          snapshot: () => ({ selectionFrozen: frozen })
        });
        if (first === "restored" || first === "not selected") {
          const content = fs.readFileSync(transcriptPath);
          const paused = {
            ...structuredClone(state),
            excludedThrough: {} as Record<string, number>
          };
          captureEnabled = false;
          await processPiTranscriptSignal(
            client,
            paused,
            signal,
            env,
            recovering
          );
          captureEnabled = true;
          expect(paused.excludedThrough[fs.realpathSync(transcriptPath)]).toBe(
            content.length
          );
          if (first === "not selected")
            fs.writeFileSync(transcriptPath, preconsent);
          await processPiTranscriptSignal(
            client,
            state,
            signal,
            env,
            recovering
          );
          expect(
            state.baselines[fs.realpathSync(transcriptPath)]
          ).toBeUndefined();
          expect(registrations).toEqual([]);
          if (first === "not selected")
            fs.appendFileSync(transcriptPath, content.subarray(frontierOffset));
          frozen = true;
        }
        if (
          first === "history" ||
          first === "registered copy" ||
          first === "recovering journal"
        ) {
          artifact = {
            ...(first === "registered copy" || first === "recovering journal"
              ? {
                  sourceFingerprint: piSourceFingerprint(
                    sourceSessionId,
                    fs.realpathSync(transcriptPath)
                  )
                }
              : {}),
            id: randomUUID(),
            sessionId: randomUUID(),
            providerCursorOffset: 0,
            providerCursorLine: 0,
            journalStartOffset: 0,
            journalStartLine: 0,
            liveStartOffset: frontierOffset,
            liveStartLine: 1
          };
        }
        if (first === "recovering journal") {
          const matchingFingerprint = artifact!.sourceFingerprint;
          for (const fingerprint of [
            undefined,
            piSourceFingerprint(sourceSessionId, "other.jsonl")
          ]) {
            artifact!.sourceFingerprint = fingerprint;
            const waiting = structuredClone(state);
            await processPiTranscriptSignal(
              client,
              waiting,
              signal,
              env,
              recovering,
              true
            );
            expect(waiting.baselines).toEqual({});
            expect(registrations).toEqual([]);
          }
          artifact!.sourceFingerprint = matchingFingerprint;
          artifact!.liveStartOffset = frontierOffset - 1;
          await expect(
            processPiTranscriptSignal(
              client,
              structuredClone(state),
              signal,
              env,
              recovering
            )
          ).rejects.toThrow("pi_session_invalid_history_boundary");
          artifact!.liveStartOffset = frontierOffset;
          const paused = {
            ...structuredClone(state),
            excludedThrough: {} as Record<string, number>
          };
          captureEnabled = false;
          await processPiTranscriptSignal(
            client,
            paused,
            signal,
            env,
            recovering,
            true
          );
          captureEnabled = true;
          expect(paused.excludedThrough[fs.realpathSync(transcriptPath)]).toBe(
            fs.statSync(transcriptPath).size
          );
          expect(registrations).toEqual([]);
          Object.assign(state, {
            pendingHistory: {
              [fs.realpathSync(transcriptPath)]: {
                sessionId: sourceSessionId,
                offset: fs.statSync(transcriptPath).size
              }
            }
          });
        }
        await processPiTranscriptSignal(
          client,
          state,
          signal,
          env,
          first === "registered copy"
            ? () => ({
                ...selectionFor(),
                adapterState: {
                  projectId: cwd,
                  sourceFingerprint: piSourceFingerprint(
                    sourceSessionId,
                    "other.jsonl"
                  )
                },
                frontierOffset: fs.statSync(transcriptPath).size
              })
            : first === "live" || first === "skipped duplicate"
              ? () => liveSelection
              : first === "history"
                ? selectionFor
                : recovering,
          first === "recovering journal"
        );
        expect(createdExternalItemIds).toEqual(["user-1:0"]);
        expect(registrations[0]).toMatchObject({
          liveStartOffset: frontierOffset,
          liveStartLine: 1
        });
        await processPiTranscriptSignal(
          client,
          structuredClone(state),
          signal,
          env,
          selectionFor
        );
        expect(createdExternalItemIds).toEqual(["user-1:0"]);
        if (first === "recovering journal") {
          fs.appendFileSync(
            transcriptPath,
            line({
              type: "message",
              id: "user-2",
              parentId: "user-1",
              timestamp: "2026-04-01T00:00:01.000Z",
              message: {
                role: "user",
                content: "Capture while recovery is blocked"
              }
            })
          );
          await processPiTranscriptSignal(
            client,
            state,
            signal,
            env,
            recovering,
            true
          );
          expect(createdExternalItemIds).toEqual(["user-1:0", "user-2:0"]);
        }
        return;
      }
      const paths = resolveKoedServerPaths(env);
      await ensureDeviceIdentity(paths, { environment: env });
      if (pendingFork) {
        const stateFile = path.join(
          env.KOED_HOME,
          "state",
          "pi-transcript-watcher.json"
        );
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify(state));
        const runtime = await startLocalAiRuntime({
          environment: env,
          serviceFactory: async () => ({
            executor: {
              capabilities: async () => ({
                curatedMemoryIntakeAvailable: false
              }),
              execute: async () => ({})
            },
            close: async () => undefined
          })
        });
        const post = request(`${runtime.url}/v1/capture/folder-context`, {
          method: "POST",
          headers: {
            authorization: readLocalRuntimeRegistration(env).authorization
          }
        });
        const response = new Promise<number | undefined>((resolve, reject) => {
          post.once("error", reject);
          post.once("response", (reply) => {
            reply.resume();
            resolve(reply.statusCode);
          });
        });
        post.flushHeaders(); // Hold the POST body until the published fork is discovered.
        const watcher = startPiTranscriptWatcher(client, env);
        try {
          await watcher.scanNow(); // No explicit wake signal from the extension.
          await watcher.stop(); // Prevent background scans from racing the explicit replay.
          expect(registrations).toHaveLength(1);
          expect(registrations[0]).toMatchObject({
            sourceSession: { repositoryIdentity: { kind: "unresolved" } }
          });
          expect(createdExternalItemIds).toContain("user-1:0");
          post.end(
            JSON.stringify({
              sourceKind: "pi",
              externalSessionId: sourceSessionId,
              cwd,
              newConversation: true
            })
          );
          expect(await response).toBe(200);
          await processPiTranscriptSignal(client, state, signal, env);
          expect(registrations).toHaveLength(2);
          expect(registrations[1]).toMatchObject({
            sourceSession: {
              folderObservation: undefined,
              currentFolderObservation: { normalizedPath: cwd },
              repositoryIdentity: { kind: "unresolved" }
            }
          });
          const key = {
            sourceKind: "pi" as const,
            externalSessionId: sourceSessionId
          };
          expect(readSourceFolderObservation(paths, key)).toBeUndefined();
          expect(readSourceRepositoryIdentity(paths, key)).toBeUndefined();
        } finally {
          post.destroy();
          await response.catch(() => undefined);
          await watcher.stop();
          await runtime.close();
        }
        return;
      }

      await resolveCaptureFolderObservation({
        sourceKind: "pi",
        externalSessionId: sourceSessionId,
        cwd,
        env,
        newConversation: true
      });

      if (checkout === "root")
        git(
          "remote",
          "set-url",
          "origin",
          "https://example.test/team/pi-moved.git"
        );
      await processPiTranscriptSignal(client, state, signal, env);
      const expectedKind =
        checkout === "non-git"
          ? "non_git_project"
          : checkout === "unavailable"
            ? "unresolved"
            : "portable_repository";
      expect(registrations[0]).toMatchObject({
        sourceSession: {
          sourceRuntime: "pi",
          cwd,
          folderObservation:
            checkout === "unavailable" ? undefined : { normalizedPath: cwd },
          repositoryIdentity: { kind: expectedKind }
        }
      });
      if (expectedKind === "portable_repository")
        expect(registrations[0]).toMatchObject({
          sourceSession: {
            repositoryIdentity: {
              key: normalizeGitRemoteUrl(
                "https://example.test/team/pi-capture.git"
              ).fingerprint,
              root: fs.realpathSync(
                checkout.startsWith("worktree") ? worktree : repo
              )
            }
          }
        });
      const firstBoundary = fs.statSync(transcriptPath).size;
      expect((cursor as { sourceOffset?: unknown } | null)?.sourceOffset).toBe(
        firstBoundary
      );
      expect(createdExternalItemIds).toEqual([
        ...(futureOnly || newOnly ? [] : [`${sourceSessionId}:0`]),
        "user-1:0"
      ]);

      if (newOnly)
        expect(Buffer.concat(uploaded).toString()).not.toContain(
          '"type":"session"'
        );
      const firstArtifact = structuredClone(artifact);
      if (checkout === "root") {
        await processPiTranscriptSignal(client, state, signal, env);
        expect(registrations.at(-1)).toMatchObject({
          sourceSession: {
            repositoryIdentity: {
              key: normalizeGitRemoteUrl(
                "https://example.test/team/pi-capture.git"
              ).fingerprint
            }
          }
        });
        expect(artifact).toEqual(firstArtifact);
        expect(registrations).toHaveLength(2);
        expect(createdExternalItemIds).toEqual([
          ...(futureOnly || newOnly ? [] : [`${sourceSessionId}:0`]),
          "user-1:0"
        ]);
      }

      captureEnabled = false;
      fs.appendFileSync(
        transcriptPath,
        line({
          type: "message",
          id: "paused-secret",
          message: { role: "user", content: "paused-secret-content" }
        })
      );
      const pausedLines = appendPaddingRecords(transcriptPath);
      await processPiTranscriptSignal(client, state, signal, env);
      fs.appendFileSync(
        transcriptPath,
        line({
          type: "message",
          id: "user-after-pause",
          parentId: "user-1",
          timestamp: "2026-04-01T00:00:10.000Z",
          message: { role: "user", content: "Capture resumed" }
        })
      );
      captureEnabled = true;
      if (futureOnly)
        await expect(
          processPiTranscriptSignal(client, state, signal, env)
        ).rejects.toThrow("interrupted successor creation");
      while (
        (cursor as { sourceOffset?: number } | null)?.sourceOffset !==
        fs.statSync(transcriptPath).size
      )
        await processPiTranscriptSignal(client, state, signal, env);
      expect(createdExternalItemIds).toEqual([
        ...(futureOnly || newOnly ? [] : [`${sourceSessionId}:0`]),
        "user-1:0",
        "user-after-pause:0"
      ]);
      expect((cursor as { sourceLine?: unknown } | null)?.sourceLine).toBe(
        pausedLines + 4
      );
      if (futureOnly) {
        expect(Buffer.concat(uploaded).toString()).not.toContain(
          "paused-secret-content"
        );
        expect(Buffer.concat(uploaded).toString()).not.toContain(
          '"type":"session"'
        );
      }
      const restartedState = JSON.parse(JSON.stringify(state)) as typeof state;

      fs.appendFileSync(
        transcriptPath,
        Array.from({ length: 8 }, (_, index) =>
          line({
            type: "message",
            id: `assistant-${index + 1}`,
            parentId: index === 0 ? "user-1" : `assistant-${index}`,
            timestamp: `2026-04-01T00:00:0${index + 1}.000Z`,
            message: {
              role: "assistant",
              provider: "openai-codex",
              model: "gpt-5.4-mini",
              content: [{ type: "text", text: "x".repeat(256) }]
            }
          })
        ).join("")
      );
      listedAfterOffsets.length = 0;
      await processPiTranscriptSignal(client, state, signal, env);
      expect(listedAfterOffsets).not.toContain(0);
      expect(
        (cursor as { sourceOffset?: number } | null)?.sourceOffset
      ).toBeLessThan(fs.statSync(transcriptPath).size);
      while (
        (cursor as { sourceOffset?: number } | null)?.sourceOffset !==
        fs.statSync(transcriptPath).size
      )
        await processPiTranscriptSignal(client, restartedState, signal, env);
      expect(createdExternalItemIds).toEqual([
        ...(futureOnly || newOnly ? [] : [`${sourceSessionId}:0`]),
        "user-1:0",
        "user-after-pause:0",
        ...Array.from({ length: 8 }, (_, index) => `assistant-${index + 1}:0`)
      ]);
      expect((cursor as { sourceOffset?: unknown } | null)?.sourceOffset).toBe(
        fs.statSync(transcriptPath).size
      );

      fs.truncateSync(transcriptPath, firstBoundary);
      await expect(
        processPiTranscriptSignal(client, state, signal, env)
      ).rejects.toThrow("pi_session_truncated");
    }
  );

  it("streams a large pre-activation baseline when opening live capture", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-pi-baseline-"));
    temporaryDirectories.push(root);
    const sessions = path.join(root, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const sourceSessionId = randomUUID();
    const transcriptPath = path.join(sessions, `${sourceSessionId}.jsonl`);
    const cwd = "/tmp/pi-large-baseline";
    fs.writeFileSync(
      transcriptPath,
      line({ type: "session", version: 3, id: sourceSessionId, cwd })
    );
    const baselineLines = appendPaddingRecords(transcriptPath);
    const baseline = fs.statSync(transcriptPath).size;
    fs.appendFileSync(transcriptPath, line({ type: "model_change" }));
    let artifact: Record<string, unknown> | null = null;
    let ensuredLiveStartLine: unknown;
    const boundary = fs.statSync(transcriptPath).size;
    const client = {
      async lookupConversationSourceArtifact() {
        throw new MemoryApiError("not found", { status: 404 });
      },
      async getEffectiveCapturePolicy() {
        return { policy: { captureState: "enabled" } };
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        ensuredLiveStartLine = input.liveStartLine;
        artifact = {
          id: randomUUID(),
          sessionId: randomUUID(),
          providerCursorOffset: 0,
          providerCursorLine: 0,
          liveStartOffset: input.liveStartOffset,
          liveStartLine: input.liveStartLine,
          sourceFingerprint: input.sourceFingerprint
        };
        return { artifact };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        artifact = {
          ...artifact,
          id: artifactId,
          providerCursorOffset: input.sourceEndOffset,
          providerCursorLine: input.sourceEndLine
        };
        return { artifact };
      },
      async getConversationSourceCursor() {
        return {
          cursor: { sourceOffset: boundary, sourceLine: baselineLines + 2 }
        };
      }
    } as unknown as MemoryApiClient;

    await processPiTranscriptSignal(
      client,
      {
        version: 1,
        activatedAt: new Date(Date.now() + 60_000).toISOString(),
        baselines: { [fs.realpathSync(transcriptPath)]: baseline }
      },
      { sourceSessionId, transcriptPath, cwd },
      {
        KOED_HOME: path.join(root, "koed"),
        PI_CODING_AGENT_SESSION_DIR: sessions
      }
    );

    expect(ensuredLiveStartLine).toBe(baselineLines + 1);
  });
});
