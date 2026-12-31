import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCaptureHookFolder } from "../src/capture-hook.js";
import {
  canonicalConversationItemKey,
  normalizeGitRemoteUrl
} from "@koed-labs/shared";

const filesystemRace = vi.hoisted(() => ({
  failReaddirPath: null as string | null,
  remainingFailures: 0
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const actualReaddir = actual.readdir as (
    ...args: unknown[]
  ) => Promise<unknown>;
  return {
    ...actual,
    readdir: (...args: unknown[]) => {
      if (
        String(args[0]) === filesystemRace.failReaddirPath &&
        filesystemRace.remainingFailures > 0
      ) {
        filesystemRace.remainingFailures -= 1;
        return Promise.reject(
          Object.assign(new Error("project directory was renamed"), {
            code: "ENOENT"
          })
        );
      }
      return actualReaddir(...args);
    }
  };
});

const { getSessionMessages, getSubagentMessages, listSubagents } = vi.hoisted(
  () => ({
    getSessionMessages: vi.fn(),
    getSubagentMessages: vi.fn(),
    listSubagents: vi.fn()
  })
);

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  getSessionMessages,
  getSubagentMessages,
  listSubagents
}));

import { MemoryApiError, type MemoryApiClient } from "../src/index.js";
import { processClaudeTranscriptSignal } from "../src/claude-transcript-capture.js";
import { createClaudeHistoricalProviderAdapter } from "../src/claude-historical-import.js";
import { startHistoricalIngestionCoordinator } from "../src/historical-ingestion-coordinator.js";
import { discoverClaudeTranscriptSignals } from "../src/claude-transcript-discovery.js";
import { registerClaudeHistoricalTranscriptSources } from "../src/claude-transcript-source.js";
import { startClaudeTranscriptWatcher } from "../src/claude-transcript-watcher.js";
import type { ClaudeWatcherState } from "../src/claude-transcript-types.js";
import {
  claudeWatcherSignalDirectory,
  signalClaudeTranscriptWatcher,
  type ClaudeTranscriptWatcherSignal
} from "../src/claude-transcript-watcher-signal.js";

const temporaryDirectories: string[] = [];

beforeEach(() => {
  const koedHome = fs.mkdtempSync(
    path.join(os.tmpdir(), "koed-claude-profile-")
  );
  temporaryDirectories.push(koedHome);
  vi.stubEnv("KOED_HOME", koedHome);
  filesystemRace.failReaddirPath = null;
  filesystemRace.remainingFailures = 0;
  listSubagents.mockResolvedValue([]);
});

afterEach(() => {
  getSessionMessages.mockReset();
  getSubagentMessages.mockReset();
  listSubagents.mockReset();
  listSubagents.mockResolvedValue([]);
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

const fixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-claude-watch-"));
  temporaryDirectories.push(root);
  const claudeHome = path.join(root, ".claude");
  const projectDirectory = path.join(claudeHome, "projects", "fixture");
  fs.mkdirSync(projectDirectory, { recursive: true });
  const sourceSessionId = randomUUID();
  const transcriptPath = path.join(
    projectDirectory,
    `${sourceSessionId}.jsonl`
  );
  return { root, claudeHome, sourceSessionId, transcriptPath };
};

describe("Claude transcript watcher", () => {
  it.each(["Stop", "StopFailure"])(
    "binds a queued %s to its original request after the next prompt",
    async (hookEventName) => {
      const { root, claudeHome, sourceSessionId, transcriptPath } = fixture();
      const env = {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(root, "koed")
      };
      const signal = { sourceSessionId, transcriptPath, cwd: root };
      const messages = ["user", "assistant", "user"].map((type, i) => ({
        uuid: randomUUID(),
        type,
        timestamp: new Date(1800000000000 + 1000 * i).toISOString(),
        message: { content: [{ type: "text", text: "message " + i }] }
      }));
      const lines = messages.map((message) => JSON.stringify(message) + "\n");
      const prefix = lines.slice(0, 2).join("");
      fs.writeFileSync(transcriptPath, prefix);
      signalClaudeTranscriptWatcher(env, { ...signal, hookEventName });
      signalClaudeTranscriptWatcher(env, {
        ...signal,
        hookEventName: "UserPromptSubmit"
      });
      fs.appendFileSync(transcriptPath, lines[2]!);
      getSessionMessages.mockResolvedValue(messages);
      const directory = claudeWatcherSignalDirectory(env);
      const pending = fs
        .readdirSync(directory)
        .map(
          (name) =>
            JSON.parse(
              fs.readFileSync(path.join(directory, name), "utf8")
            ) as ClaudeTranscriptWatcherSignal
        )
        .find((s) => s.boundaryHook);
      if (!pending) throw new Error("Missing completion signal");
      expect(pending.boundaryOffset).toBe(Buffer.byteLength(prefix));
      const artifact = {
        id: randomUUID(),
        sessionId: randomUUID(),
        sourceComponentId: "main",
        journalStartOffset: 0,
        providerCursorOffset: 0,
        providerCursorLine: 0
      };
      const created: Record<string, unknown>[] = [];
      const client = {
        async lookupConversationSourceArtifact() {
          return { artifact };
        },
        async appendConversationSourceSegment(
          _id: string,
          input: { sourceEndOffset: number; sourceEndLine: number }
        ) {
          return {
            artifact: {
              ...artifact,
              providerCursorOffset: input.sourceEndOffset,
              providerCursorLine: input.sourceEndLine
            }
          };
        },
        async createConversationItems({
          items
        }: {
          items: Record<string, unknown>[];
        }) {
          created.push(...items);
          return { items: items.map(() => ({ id: randomUUID() })) };
        },
        async projectConversationItems() {
          return {};
        }
      } as unknown as MemoryApiClient;
      await processClaudeTranscriptSignal(
        client,
        { version: 2, activatedAt: "2026-01-01T00:00:00Z", cursors: {} },
        pending,
        env
      );
      expect(
        created.filter((item) => item.sourceEventType === "turn_completed")
      ).toMatchObject([
        {
          externalTurnId: messages[0]!.uuid,
          sourceSequence: 1999,
          rawJson: {
            payload: {
              sourceFrontierOffset: Buffer.byteLength(prefix),
              sourceFrontierLine: 2
            }
          },
          metadata: {
            turnOutcome: hookEventName === "Stop" ? "completed" : "failed"
          }
        }
      ]);
      expect(
        created.some((item) => item.externalTurnId === messages[2]!.uuid)
      ).toBe(true);
    }
  );
  it.each([
    ["/tmp/project", false],
    ["relative/project", false],
    [undefined, false],
    ["/tmp/project", true]
  ] as const)(
    "pins component frontiers and uses a valid recorded folder (%s, legacy boundary: %s)",
    async (recordedCwd, legacyBoundary) => {
      const { claudeHome, sourceSessionId, transcriptPath } = fixture();
      const agentId = "bounded-history";
      const subagentDirectory = path.join(
        path.dirname(transcriptPath),
        sourceSessionId,
        "subagents"
      );
      const subagentPath = path.join(
        subagentDirectory,
        `agent-${agentId}.jsonl`
      );
      fs.mkdirSync(subagentDirectory, { recursive: true });
      const historicalRecord = (id: string, type: string) =>
        `${JSON.stringify({
          uuid: id,
          sessionId: sourceSessionId,
          cwd: recordedCwd,
          timestamp: "2026-08-11T12:00:00.000Z",
          type,
          payload: "x".repeat(700)
        })}\n`;
      const mainHistory = [
        historicalRecord(randomUUID(), "user"),
        historicalRecord(randomUUID(), "assistant"),
        historicalRecord(randomUUID(), "assistant")
      ].join("");
      const auxiliaryHistory = historicalRecord(randomUUID(), "assistant");
      fs.writeFileSync(transcriptPath, mainHistory);
      fs.writeFileSync(subagentPath, auxiliaryHistory);
      const mainFrontier = Buffer.byteLength(mainHistory);
      const auxiliaryFrontier = Buffer.byteLength(auxiliaryHistory);
      const mainTail = historicalRecord(randomUUID(), "assistant").slice(0, -1);
      const auxiliaryTail = historicalRecord(randomUUID(), "assistant").slice(
        0,
        -1
      );
      fs.appendFileSync(transcriptPath, mainTail);
      fs.appendFileSync(subagentPath, auxiliaryTail);
      const savedMain = legacyBoundary
        ? fs.statSync(transcriptPath).size
        : mainFrontier;
      const savedAuxiliary = legacyBoundary
        ? fs.statSync(subagentPath).size
        : auxiliaryFrontier;
      fs.appendFileSync(transcriptPath, "\n");
      fs.appendFileSync(subagentPath, "\n");
      listSubagents.mockResolvedValue([agentId]);

      const artifacts = new Map<string, Record<string, unknown>>();
      const appended: string[] = [];
      const client = {
        async lookupConversationSourceArtifact(input: {
          sourceComponentId: string;
        }) {
          const artifact = artifacts.get(input.sourceComponentId);
          if (!artifact) throw new MemoryApiError("not found", { status: 404 });
          return { artifact };
        },
        async ensureConversationSourceArtifact(input: Record<string, unknown>) {
          expect(input).toMatchObject({
            sourceSession: {
              repositoryIdentity: {
                kind: "unresolved",
                root: null,
                checkoutId: null
              }
            }
          });
          const componentId = String(input.sourceComponentId);
          const artifact = {
            id: `artifact-${componentId}`,
            sessionId: randomUUID(),
            sourceComponentId: componentId,
            providerCursorOffset: 0,
            providerCursorLine: 0,
            journalStartOffset: 0,
            liveStartOffset: input.liveStartOffset,
            liveStartLine: input.liveStartLine
          };
          artifacts.set(componentId, artifact);
          return { artifact };
        },
        async appendConversationSourceSegment(
          artifactId: string,
          input: Record<string, unknown>
        ) {
          const componentId = artifactId.replace("artifact-", "");
          appended.push(componentId);
          const artifact = {
            ...artifacts.get(componentId),
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine
          };
          artifacts.set(componentId, artifact);
          return { artifact };
        }
      } as unknown as MemoryApiClient;

      const register = () =>
        registerClaudeHistoricalTranscriptSources(
          client,
          {
            sourceSessionId,
            transcriptPath,
            cwd: "/caller/unrelated-project",
            hookEventName: "HistoricalImport"
          },
          {
            CLAUDE_CONFIG_DIR: claudeHome,
            KOED_HOME: path.join(claudeHome, "koed")
          },
          {
            components: [
              {
                componentId: "main",
                componentRole: "primary",
                parentComponentId: null,
                frontierOffset: savedMain,
                frontierLine: 3
              },
              {
                componentId: `subagent.${agentId}`,
                componentRole: "auxiliary",
                parentComponentId: "main",
                frontierOffset: savedAuxiliary,
                frontierLine: 1
              }
            ],
            maxBytesPerPass: 1_024
          }
        );
      const registered = await register();

      expect(appended).toEqual(["main"]);
      expect(artifacts.get("main")).toMatchObject({
        liveStartOffset: mainFrontier,
        liveStartLine: 3
      });
      expect(artifacts.get(`subagent.${agentId}`)).toMatchObject({
        liveStartOffset: auxiliaryFrontier,
        liveStartLine: 1,
        providerCursorOffset: 0
      });
      expect(registered[0]?.providerCursorOffset).toBeLessThan(mainFrontier);
      expect(
        registered.map((artifact) => artifact.registrationFrontierOffset)
      ).toEqual([mainFrontier, auxiliaryFrontier]);
      if (legacyBoundary) {
        artifacts.set("main", {
          ...artifacts.get("main"),
          providerCursorOffset: 0,
          liveStartOffset: savedMain
        });
        const resumed = await register();
        expect(resumed[0]).toMatchObject({
          sourceComponentId: "main",
          registrationFailureReason: "claude_historical_frontier_unterminated"
        });
        expect(appended).toEqual(["main", `subagent.${agentId}`]);
      }
    }
  );

  it.each([false, true])(
    "uses the earlier activation frontier of an existing live artifact (live-only: %s)",
    async (liveOnly) => {
      const { claudeHome, sourceSessionId, transcriptPath } = fixture();
      const activationRecord = `${JSON.stringify({
        uuid: randomUUID(),
        sessionId: sourceSessionId,
        cwd: "/tmp/project",
        timestamp: "2026-08-11T12:00:00.000Z",
        type: "user"
      })}\n`;
      fs.writeFileSync(transcriptPath, activationRecord);
      const activationFrontier = Buffer.byteLength(activationRecord);
      const liveRecord = `${JSON.stringify({
        uuid: randomUUID(),
        sessionId: sourceSessionId,
        cwd: "/tmp/project",
        timestamp: "2026-08-11T12:01:00.000Z",
        type: "assistant"
      })}\n`;
      fs.appendFileSync(transcriptPath, liveRecord);
      const discoveryFrontier = fs.statSync(transcriptPath).size;
      const parent = {
        id: "artifact-main",
        sessionId: randomUUID(),
        sourceComponentId: "main",
        sourceFingerprint: createHash("sha256")
          .update(
            JSON.stringify({
              adapter: "claude-code-transcript-v1",
              sessionId: sourceSessionId,
              component: "main"
            })
          )
          .digest("hex"),
        providerCursorOffset: liveOnly ? discoveryFrontier : activationFrontier,
        providerCursorLine: liveOnly ? 2 : 1,
        journalStartOffset: liveOnly ? activationFrontier : 0,
        journalStartLine: liveOnly ? 1 : 0,
        liveStartOffset: activationFrontier,
        liveStartLine: 1
      };
      const historyArtifact = {
        ...parent,
        id: "artifact-history",
        sourceComponentId: "history",
        providerCursorOffset: 0,
        providerCursorLine: 0,
        journalStartOffset: 0,
        journalStartLine: 0
      };
      const journalledRecord = liveOnly ? liveRecord : activationRecord;
      const ensureConversationSourceArtifact = vi.fn(async () => ({
        artifact: historyArtifact
      }));
      const appendConversationSourceSegment = vi.fn(async () => ({
        artifact: {
          ...historyArtifact,
          providerCursorOffset: activationFrontier,
          providerCursorLine: 1
        }
      }));
      const client = {
        lookupConversationSourceArtifact: vi.fn(async () => ({
          artifact: parent
        })),
        listConversationSourceSegments: vi.fn(async () => ({
          segments: [
            {
              id: "segment-main",
              sourceStartOffset: liveOnly ? activationFrontier : 0,
              sourceStartLine: liveOnly ? 1 : 0,
              sourceEndOffset: parent.providerCursorOffset,
              plaintextDigest: createHash("sha256")
                .update(journalledRecord)
                .digest("hex"),
              plaintextSize: Buffer.byteLength(journalledRecord)
            }
          ]
        })),
        ensureConversationSourceArtifact,
        appendConversationSourceSegment
      } as unknown as MemoryApiClient;

      const registered = await registerClaudeHistoricalTranscriptSources(
        client,
        {
          sourceSessionId,
          transcriptPath,
          cwd: "/tmp/project",
          hookEventName: "HistoricalImport"
        },
        {
          CLAUDE_CONFIG_DIR: claudeHome,
          KOED_HOME: path.join(claudeHome, "koed")
        },
        {
          components: [
            {
              componentId: "main",
              componentRole: "primary",
              parentComponentId: null,
              frontierOffset: discoveryFrontier,
              frontierLine: 2
            }
          ]
        }
      );

      expect(registered[0]?.registrationFrontierOffset).toBe(
        activationFrontier
      );
      if (liveOnly) {
        expect(registered[0]?.id).toBe(historyArtifact.id);
        expect(
          ensureConversationSourceArtifact
        ).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sourceComponentId: "history",
            parentSourceComponentId: "main",
            journalStartOffset: 0,
            liveStartOffset: activationFrontier
          })
        );
        expect(appendConversationSourceSegment).toHaveBeenCalledExactlyOnceWith(
          historyArtifact.id,
          expect.objectContaining({
            sourceEndOffset: activationFrontier,
            bytesBase64: Buffer.from(activationRecord).toString("base64")
          })
        );
      } else {
        expect(registered[0]?.id).toBe(parent.id);
        expect(ensureConversationSourceArtifact).not.toHaveBeenCalled();
        expect(appendConversationSourceSegment).not.toHaveBeenCalled();
      }
    }
  );

  it("settles an existing Claude source with an invalid CRLF boundary after restart", async () => {
    const { root, claudeHome, sourceSessionId, transcriptPath } = fixture();
    const nextId = randomUUID();
    const nextPath = path.join(path.dirname(transcriptPath), `${nextId}.jsonl`);
    const record = (sessionId: string, timestamp: string) =>
      `${JSON.stringify({
        sessionId,
        uuid: randomUUID(),
        type: "user",
        cwd: "/tmp/project",
        timestamp
      })}\r\n`;
    const timestamp = "2026-08-17T00:00:00.000Z";
    const earlier = record(sourceSessionId, "2026-08-16T00:00:00.000Z");
    const original = earlier + record(sourceSessionId, timestamp);
    const next = record(nextId, "2026-08-15T00:00:00.000Z");
    fs.writeFileSync(transcriptPath, original);
    fs.writeFileSync(nextPath, next);
    const koedHome = path.join(root, "koed");
    const stateDir = path.join(koedHome, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const statePath = path.join(stateDir, "claude-historical-ingestion.json");
    const entries = [
      {
        candidateId: sourceSessionId,
        artifactId: "original",
        sourceId: "first-source",
        bytes: original,
        frontierOffset: Buffer.byteLength(earlier) - 1,
        frontierLine: 1,
        lines: 2,
        latestActivityAt: timestamp,
        state: "importing",
        failureReason: null as string | null
      },
      {
        candidateId: nextId,
        artifactId: "next",
        sourceId: "next-source",
        bytes: next,
        frontierOffset: Buffer.byteLength(next),
        frontierLine: 1,
        lines: 1,
        latestActivityAt: "2026-08-15T00:00:00.000Z",
        state: "completed",
        failureReason: null as string | null
      }
    ];
    const runId = randomUUID();
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        runId,
        selectionFrozen: true,
        runCompleted: false,
        selections: entries.map(
          ({
            candidateId,
            frontierOffset,
            frontierLine,
            latestActivityAt
          }) => ({
            aiClient: "claude",
            candidateId,
            frontierOffset,
            frontierLine,
            latestActivityAt
          })
        )
      })
    );
    let interruptSkip = true;
    const client = {
      effectiveCapturePolicy: async () => ({
        policy: { visibility: "personal", captureState: "enabled" }
      }),
      historicalImportAdmission: async () => ({ admitted: true }),
      lookupConversationSourceArtifact: async ({
        externalSessionId
      }: {
        externalSessionId: string;
      }) => {
        const entry = entries.find(
          (entry) => entry.candidateId === externalSessionId
        )!;
        return {
          artifact: {
            id: entry.artifactId,
            providerCursorOffset: Buffer.byteLength(entry.bytes),
            providerCursorLine: entry.lines,
            journalStartOffset: 0,
            liveStartOffset: entry.frontierOffset,
            liveStartLine: entry.frontierLine
          }
        };
      },
      listConversationSourceSegments: async (artifactId: string) => {
        const entry = entries.find((entry) => entry.artifactId === artifactId)!;
        return {
          segments: [
            {
              sourceStartOffset: 0,
              sourceEndOffset: Buffer.byteLength(entry.bytes),
              plaintextSize: Buffer.byteLength(entry.bytes),
              plaintextDigest: createHash("sha256")
                .update(entry.bytes)
                .digest("hex")
            }
          ]
        };
      },
      lookupHistoricalImportSource: async (artifactId: string) => {
        const entry = entries.find((entry) => entry.artifactId === artifactId)!;
        return {
          source: {
            id: entry.sourceId,
            runId,
            state: entry.state,
            failureReason: entry.failureReason
          }
        };
      },
      transitionHistoricalImportSource: async (
        sourceId: string,
        input: { expectedState: string; state: string; failureReason?: string }
      ) => {
        const entry = entries.find((entry) => entry.sourceId === sourceId)!;
        expect(entry.state).toBe(input.expectedState);
        if (input.state === "skipped" && interruptSkip)
          throw new Error("interrupted skip");
        entry.state = input.state;
        entry.failureReason = input.failureReason ?? null;
        return {
          source: {
            id: entry.sourceId,
            runId,
            state: entry.state,
            failureReason: entry.failureReason
          }
        };
      },
      transitionHistoricalImportRun: vi.fn(async () => {
        expect(entries.map(({ state }) => state)).toEqual([
          "skipped",
          "completed"
        ]);
      })
    };
    const start = () =>
      startHistoricalIngestionCoordinator({
        adapter: createClaudeHistoricalProviderAdapter({
          client: client as unknown as MemoryApiClient,
          env: { CLAUDE_CONFIG_DIR: claudeHome, KOED_HOME: koedHome }
        }),
        koedHome,
        retryMs: 60_000
      });
    const initial = start();
    try {
      await vi.waitFor(() => expect(entries[0]?.state).toBe("failed"));
      expect(
        initial.selectionFor(sourceSessionId)?.terminalState
      ).toBeUndefined();
      expect(client.transitionHistoricalImportRun).not.toHaveBeenCalled();
    } finally {
      await initial.stop();
    }
    interruptSkip = false;
    const resumed = start();
    try {
      await vi.waitFor(() =>
        expect(resumed.snapshot().runCompleted).toBe(true)
      );
      expect(resumed.selectionFor(sourceSessionId)?.terminalState).toBe(
        "skipped"
      );
      expect(resumed.selectionFor(nextId)?.terminalState).toBe("completed");
      expect(entries[0]?.failureReason).toBe(
        "claude_historical_frontier_unterminated"
      );
      expect(
        client.transitionHistoricalImportRun
      ).toHaveBeenCalledExactlyOnceWith(runId, {
        expectedState: "importing",
        state: "completed"
      });
    } finally {
      await resumed.stop();
    }
  });

  it("retains failed signal work and converges after a transient API outage", async () => {
    const { root, claudeHome, sourceSessionId, transcriptPath } = fixture();
    const messageId = randomUUID();
    const timestamp = new Date(Date.now() + 1_000).toISOString();
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "user",
        uuid: messageId,
        sessionId: sourceSessionId,
        cwd: "/tmp/project",
        timestamp
      })}\n`
    );
    getSessionMessages.mockResolvedValue([
      {
        type: "user",
        uuid: messageId,
        message: { content: [{ type: "text", text: "Recover me" }] }
      }
    ]);
    const capturedSessionId = randomUUID();
    let artifact: Record<string, unknown> | null = null;
    const segments: Array<Record<string, unknown>> = [];
    let projectionAttempts = 0;
    let apiAvailable = false;
    const client = {
      async lookupConversationSourceArtifact() {
        if (!artifact) throw new MemoryApiError("not found", { status: 404 });
        return { artifact };
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        artifact = {
          id: randomUUID(),
          sessionId: capturedSessionId,
          sourceGenerationId: randomUUID(),
          sourceComponentId: "main",
          providerCursorOffset: input.journalStartOffset,
          providerCursorLine: input.journalStartLine,
          journalStartOffset: input.journalStartOffset
        };
        return { artifact };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        const bytes = Buffer.from(String(input.bytesBase64), "base64");
        segments.push({
          id: randomUUID(),
          sourceStartOffset: input.expectedProviderOffset,
          sourceEndOffset: input.sourceEndOffset,
          plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
          plaintextSize: bytes.length
        });
        artifact = {
          ...artifact,
          id: artifactId,
          providerCursorOffset: input.sourceEndOffset,
          providerCursorLine: input.sourceEndLine
        };
        return { artifact };
      },
      async listConversationSourceSegments() {
        return { segments };
      },
      async createConversationItems(input: {
        items: Array<Record<string, unknown>>;
      }) {
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        projectionAttempts += 1;
        if (!apiAvailable) {
          throw new Error("memory API unavailable");
        }
        return {};
      }
    } as unknown as MemoryApiClient;
    const env = {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(root, "koed"),
      MEMORY_CLAUDE_TRANSCRIPT_DEBOUNCE_MS: "25",
      MEMORY_CLAUDE_TRANSCRIPT_RETRY_BASE_MS: "100",
      MEMORY_CLAUDE_TRANSCRIPT_RETRY_MAX_MS: "100"
    };
    const watcher = startClaudeTranscriptWatcher(client, env);
    signalClaudeTranscriptWatcher(env, {
      sourceSessionId,
      transcriptPath,
      cwd: "/tmp/project",
      observedAt: timestamp
    });

    try {
      await vi.waitFor(() => expect(projectionAttempts).toBeGreaterThan(0), {
        timeout: 2_000,
        interval: 20
      });
      const signalEntries = fs.readdirSync(claudeWatcherSignalDirectory(env), {
        withFileTypes: true
      });
      expect(signalEntries).toHaveLength(1);
      expect(signalEntries[0]?.name).toMatch(/\.json$/);

      apiAvailable = true;
      const failedAttempts = projectionAttempts;
      await vi.waitFor(
        () => expect(projectionAttempts).toBeGreaterThan(failedAttempts),
        {
          timeout: 2_000,
          interval: 20
        }
      );
      await vi.waitFor(
        () =>
          expect(
            fs
              .readdirSync(claudeWatcherSignalDirectory(env))
              .filter((name) => name.endsWith(".json"))
          ).toEqual([]),
        {
          timeout: 2_000,
          interval: 20
        }
      );
    } finally {
      await watcher.stop();
    }
  });

  it("discovers a live transcript after a missed hook without importing pre-activation history", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "user",
        uuid: randomUUID(),
        sessionId: sourceSessionId,
        cwd: "/tmp/claude-project",
        timestamp: "2026-08-11T12:00:01.000Z"
      })}\n`
    );
    fs.utimesSync(
      transcriptPath,
      new Date("2026-08-11T12:00:01.000Z"),
      new Date("2026-08-11T12:00:01.000Z")
    );

    await expect(
      discoverClaudeTranscriptSignals(
        {
          version: 2,
          activatedAt: "2026-08-11T12:00:00.000Z",
          cursors: {}
        },
        {
          CLAUDE_CONFIG_DIR: claudeHome,
          KOED_HOME: path.join(claudeHome, "koed")
        }
      )
    ).resolves.toEqual([
      expect.objectContaining({
        sourceSessionId,
        transcriptPath,
        cwd: "/tmp/claude-project",
        hookEventName: "FilesystemRecovery"
      })
    ]);

    await expect(
      discoverClaudeTranscriptSignals(
        {
          version: 2,
          activatedAt: "2026-08-11T12:00:02.000Z",
          cursors: {}
        },
        {
          CLAUDE_CONFIG_DIR: claudeHome,
          KOED_HOME: path.join(claudeHome, "koed")
        }
      )
    ).resolves.toEqual([]);
  });

  const checkLiveSuffix = async (mode: string) => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const firstUserId = randomUUID();
    const assistantId = randomUUID();
    const firstLine = `${JSON.stringify({
      uuid: firstUserId,
      sessionId: sourceSessionId,
      cwd: "/tmp/claude-project",
      timestamp: "2026-08-11T12:00:00.000Z",
      type: "user"
    })}\n`;
    const secondLine = `${JSON.stringify({
      uuid: assistantId,
      sessionId: sourceSessionId,
      cwd: "/tmp/claude-project",
      timestamp: "2026-08-11T12:00:01.000Z",
      type: "assistant"
    })}\n`;
    fs.writeFileSync(transcriptPath, firstLine);
    const persistedBeforeRestart = JSON.stringify({
      version: 2,
      activatedAt: "2026-08-11T11:59:59.000Z",
      cursors: {
        [`${sourceSessionId}\u0000main`]: {
          messageCount: 1,
          updatedAt: "2026-08-11T12:00:00.000Z"
        }
      }
    });
    const state = JSON.parse(persistedBeforeRestart) as {
      version: 2;
      activatedAt: string;
      cursors: Record<string, { messageCount: number; updatedAt: string }>;
    };
    fs.appendFileSync(transcriptPath, secondLine);
    if (mode === "first scan") {
      state.activatedAt = "2026-08-11T12:00:00.500Z";
      state.cursors = {};
    }
    fs.utimesSync(
      transcriptPath,
      new Date("2026-08-11T12:00:01.000Z"),
      new Date("2026-08-11T12:00:01.000Z")
    );
    getSessionMessages.mockResolvedValue([
      {
        type: "user",
        uuid: firstUserId,
        message: { content: [{ type: "text", text: "Before restart" }] }
      },
      {
        type: "assistant",
        uuid: assistantId,
        message: { content: [{ type: "text", text: "After restart" }] }
      }
    ]);

    const discovered = await discoverClaudeTranscriptSignals(state, {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(claudeHome, "koed")
    });
    expect(discovered).toHaveLength(1);

    const capturedSessionId = randomUUID();
    const sourceGenerationId = randomUUID();
    let artifact: Record<string, unknown> | null = null;
    const segments: Array<Record<string, unknown>> = [];
    const createdItems: Array<Record<string, unknown>> = [];
    const client = {
      async lookupConversationSourceArtifact() {
        if (!artifact) throw new MemoryApiError("not found", { status: 404 });
        return { artifact };
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        artifact = {
          id: randomUUID(),
          sessionId: capturedSessionId,
          sourceGenerationId,
          sourceComponentId: "main",
          providerCursorOffset: input.journalStartOffset,
          providerCursorLine: input.journalStartLine,
          journalStartOffset: input.journalStartOffset
        };
        return { artifact };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        const bytes = Buffer.from(String(input.bytesBase64), "base64");
        segments.push({
          id: randomUUID(),
          sourceStartOffset: input.expectedProviderOffset,
          sourceEndOffset: input.sourceEndOffset,
          plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
          plaintextSize: bytes.length
        });
        artifact = {
          ...artifact,
          id: artifactId,
          providerCursorOffset: input.sourceEndOffset,
          providerCursorLine: input.sourceEndLine
        };
        return { artifact };
      },
      async listConversationSourceSegments() {
        return { segments };
      },
      async createConversationItems(input: {
        items: Array<Record<string, unknown>>;
      }) {
        createdItems.push(...input.items);
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        return {};
      }
    } as unknown as MemoryApiClient;

    await processClaudeTranscriptSignal(client, state, discovered[0]!, {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(claudeHome, "koed")
    });

    expect(createdItems.map((item) => item.sourceEventType)).toEqual([
      "agent_message"
    ]);
    expect(createdItems.map((item) => item.rawText)).toEqual(["After restart"]);
    expect(state.cursors[`${sourceSessionId}\u0000main`]?.messageCount).toBe(2);
    await expect(
      discoverClaudeTranscriptSignals(state, {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(claudeHome, "koed")
      })
    ).resolves.toEqual([]);
  };
  it.each(["restart", "first scan"])(
    "captures only the live suffix on %s",
    checkLiveSuffix
  );

  it.each([
    "root",
    "subdirectory",
    "worktree-one",
    "worktree-two",
    "unavailable"
  ])(
    "journals complete source bytes and the shared assignment from %s before Projection",
    async (checkout) => {
      const { root, claudeHome, sourceSessionId, transcriptPath } = fixture();
      const repo = path.join(root, "repository");
      fs.mkdirSync(repo);
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
      git("init");
      git(
        "remote",
        "add",
        "origin",
        "https://example.test/team/claude-capture.git"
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
      const cwd =
        checkout === "root"
          ? repo
          : checkout === "subdirectory"
            ? path.join(repo, checkout)
            : worktree;
      const userId = randomUUID();
      const assistantId = randomUUID();
      const toolResultId = randomUUID();
      const finalAssistantId = randomUUID();
      const timestamp = "2026-08-11T12:00:00.000Z";
      fs.writeFileSync(
        transcriptPath,
        [
          { uuid: userId, timestamp, type: "user" },
          {
            uuid: assistantId,
            timestamp: "2026-08-11T12:00:01.000Z",
            type: "assistant"
          },
          {
            uuid: toolResultId,
            timestamp: "2026-08-11T12:00:02.000Z",
            type: "user"
          },
          {
            uuid: finalAssistantId,
            timestamp: "2026-08-11T12:00:03.000Z",
            type: "assistant"
          }
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n"
      );
      getSessionMessages.mockResolvedValue([
        {
          type: "user",
          uuid: userId,
          message: { content: [{ type: "text", text: "Question" }] }
        },
        {
          type: "assistant",
          uuid: assistantId,
          message: {
            content: [
              { type: "text", text: "Answer" },
              { type: "thinking", text: "Check the source first." },
              { type: "tool_use", id: "tool-1", name: "Read", input: {} }
            ]
          }
        },
        {
          type: "user",
          uuid: toolResultId,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool-1",
                content: "source contents"
              }
            ]
          }
        },
        {
          type: "assistant",
          uuid: finalAssistantId,
          message: { content: [{ type: "text", text: "Final answer" }] }
        }
      ]);

      const operations: string[] = [];
      const capturedSessionId = randomUUID();
      let artifact: Record<string, unknown> | null = null;
      let ensuredArtifact: Record<string, unknown> | null = null;
      const createdItems: Array<Record<string, unknown>> = [];
      const client = {
        async lookupConversationSourceArtifact() {
          throw new MemoryApiError("not found", { status: 404 });
        },
        async ensureConversationSourceArtifact(input: Record<string, unknown>) {
          operations.push("journal-created");
          ensuredArtifact = input;
          artifact = {
            id: randomUUID(),
            sessionId: capturedSessionId,
            sourceGenerationId: randomUUID(),
            sourceComponentId: input.sourceComponentId,
            providerCursorOffset: input.journalStartOffset,
            providerCursorLine: input.journalStartLine,
            journalStartOffset: input.journalStartOffset
          };
          return { artifact };
        },
        async appendConversationSourceSegment(
          _artifactId: string,
          input: Record<string, unknown>
        ) {
          operations.push("journal-appended");
          artifact = {
            ...artifact,
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine
          };
          return { artifact };
        },
        async listConversationSourceSegments() {
          throw new Error("existing source segments were not expected");
        },
        async createConversationItems(input: {
          items: Record<string, unknown>[];
        }) {
          operations.push("items");
          createdItems.push(...input.items);
          return {
            items: input.items.map((item) => ({ ...item, id: randomUUID() }))
          };
        },
        async projectConversationItems() {
          operations.push("project");
          return {};
        }
      } as unknown as MemoryApiClient;
      const state: {
        version: 2;
        activatedAt: string;
        cursors: Record<string, { messageCount: number; updatedAt: string }>;
      } = {
        version: 2 as const,
        activatedAt: "2026-08-11T11:59:59.000Z",
        cursors: {}
      };

      await recordCaptureHookFolder(
        { KOED_HOME: path.join(root, "koed") },
        {
          sourceSessionId,
          cwd,
          hookEventName: "SessionStart",
          sessionStartSource: "startup"
        },
        ["--source=claude"]
      );
      await processClaudeTranscriptSignal(
        client,
        state,
        {
          sourceSessionId,
          transcriptPath,
          cwd,
          hookEventName: "Stop",
          observedAt: "2026-08-11T12:00:02.000Z"
        },
        { CLAUDE_CONFIG_DIR: claudeHome, KOED_HOME: path.join(root, "koed") }
      );

      expect(operations.indexOf("journal-appended")).toBeLessThan(
        operations.indexOf("items")
      );
      expect(ensuredArtifact).toMatchObject({
        sourceKind: "claude-code",
        sourceComponentId: "main",
        sourceComponentRole: "primary",
        parentSourceComponentId: null,
        contentFraming: "jsonl",
        artifactFormat: "claude_session_jsonl",
        artifactFormatVersion: 1
      });
      expect(ensuredArtifact).toMatchObject({
        sourceSession: { cwd, sourceRuntime: "claude-code" }
      });
      if (checkout === "unavailable") {
        expect(ensuredArtifact).toMatchObject({
          sourceSession: {
            repositoryIdentity: {
              kind: "unresolved",
              key: null,
              reason: "probe_failed"
            }
          }
        });
      } else {
        expect(ensuredArtifact).toMatchObject({
          sourceSession: {
            repositoryIdentity: {
              kind: "portable_repository",
              key: normalizeGitRemoteUrl(
                "https://example.test/team/claude-capture.git"
              ).fingerprint,
              root: fs.realpathSync(
                checkout.startsWith("worktree") ? worktree : repo
              )
            }
          }
        });
      }
      expect(ensuredArtifact).not.toHaveProperty(
        "sourceComponentSchemaVersion"
      );
      expect(createdItems).toHaveLength(7);
      expect(
        new Set(createdItems.map((item) => item.sourceSequence)).size
      ).toBe(7);
      expect(createdItems.map((item) => item.sourceEventType)).toEqual([
        "user_message",
        "agent_message",
        "agent_reasoning",
        "tool_call",
        "tool_result",
        "agent_message",
        "turn_completed"
      ]);
      expect(
        new Set(createdItems.slice(0, -1).map((item) => item.externalTurnId))
      ).toEqual(new Set([userId]));
      expect(createdItems.slice(0, -1).map((item) => item.eventTime)).toEqual([
        "2026-08-11T12:00:00.000Z",
        "2026-08-11T12:00:01.000Z",
        "2026-08-11T12:00:01.000Z",
        "2026-08-11T12:00:01.000Z",
        "2026-08-11T12:00:02.000Z",
        "2026-08-11T12:00:03.000Z"
      ]);
      expect(createdItems[0]).toMatchObject({
        canonicalStableItemId: `main:${userId}:0`,
        observationComponent: "message",
        canonicalItemKey: canonicalConversationItemKey({
          provider: "claude-code",
          externalThreadId: sourceSessionId,
          externalTurnId: userId,
          stableItemId: `main:${userId}:0`,
          component: "message"
        })
      });
      expect(state.cursors[`${sourceSessionId}\u0000main`]?.messageCount).toBe(
        4
      );
    }
  );

  it("keeps assistant records in their user turn across incremental scans", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const userId = randomUUID();
    const assistantId = randomUUID();
    const userLine = `${JSON.stringify({
      uuid: userId,
      timestamp: "2026-08-11T12:00:00.000Z",
      type: "user"
    })}\n`;
    const assistantLine = `${JSON.stringify({
      uuid: assistantId,
      timestamp: "2026-08-11T12:00:01.000Z",
      type: "assistant"
    })}\n`;
    fs.writeFileSync(transcriptPath, userLine);
    const userMessage = {
      type: "user",
      uuid: userId,
      message: {
        content: [
          { type: "text", text: "Question" },
          { type: "text", text: "More context" }
        ]
      }
    };
    const assistantMessage = {
      type: "assistant",
      uuid: assistantId,
      message: { content: [{ type: "text", text: "Answer" }] }
    };
    getSessionMessages
      .mockResolvedValueOnce([userMessage])
      .mockResolvedValueOnce([userMessage, assistantMessage]);

    const capturedSessionId = randomUUID();
    const sourceGenerationId = randomUUID();
    let artifact: Record<string, unknown> | null = null;
    const segments: Array<Record<string, unknown>> = [];
    const createdItems: Array<Record<string, unknown>> = [];
    const client = {
      async lookupConversationSourceArtifact() {
        if (!artifact) throw new MemoryApiError("not found", { status: 404 });
        return { artifact };
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        artifact = {
          id: randomUUID(),
          sessionId: capturedSessionId,
          sourceGenerationId,
          sourceComponentId: "main",
          providerCursorOffset: input.journalStartOffset,
          providerCursorLine: input.journalStartLine,
          journalStartOffset: input.journalStartOffset
        };
        return { artifact };
      },
      async appendConversationSourceSegment(
        _artifactId: string,
        input: Record<string, unknown>
      ) {
        const bytes = Buffer.from(String(input.bytesBase64), "base64");
        segments.push({
          id: randomUUID(),
          sourceStartOffset: input.expectedProviderOffset,
          sourceEndOffset: input.sourceEndOffset,
          plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
          plaintextSize: bytes.length
        });
        artifact = {
          ...artifact,
          providerCursorOffset: input.sourceEndOffset,
          providerCursorLine: input.sourceEndLine
        };
        return { artifact };
      },
      async listConversationSourceSegments() {
        return { segments };
      },
      async createConversationItems(input: {
        items: Array<Record<string, unknown>>;
      }) {
        createdItems.push(...input.items);
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        return {};
      }
    } as unknown as MemoryApiClient;
    const state: {
      version: 2;
      activatedAt: string;
      cursors: Record<string, { messageCount: number; updatedAt: string }>;
    } = {
      version: 2 as const,
      activatedAt: "2026-08-11T11:59:59.000Z",
      cursors: {}
    };
    const signal = {
      sourceSessionId,
      transcriptPath,
      cwd: "/tmp/project",
      observedAt: "2026-08-11T12:00:02.000Z"
    };

    await processClaudeTranscriptSignal(client, state, signal, {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(claudeHome, "koed")
    });
    fs.appendFileSync(transcriptPath, assistantLine);
    await processClaudeTranscriptSignal(client, state, signal, {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(claudeHome, "koed")
    });

    expect(createdItems.map((item) => item.externalTurnId)).toEqual([
      userId,
      userId,
      userId
    ]);
    expect(createdItems.map((item) => item.sourceEventType)).toEqual([
      "user_message",
      "user_message",
      "agent_message"
    ]);
    expect(
      createdItems.map(
        (item) =>
          (item.metadata as Record<string, unknown>).sourceMessageBlockCount
      )
    ).toEqual([2, 2, undefined]);
  });

  it("does not advance the durable message cursor until projection succeeds", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const userId = randomUUID();
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        uuid: userId,
        timestamp: "2026-08-11T12:00:00.000Z",
        type: "user"
      })}\n`
    );
    getSessionMessages.mockResolvedValue([
      {
        type: "user",
        uuid: userId,
        message: { content: [{ type: "text", text: "Retry me" }] }
      }
    ]);
    const capturedSessionId = randomUUID();
    const sourceGenerationId = randomUUID();
    let artifact: Record<string, unknown> | null = null;
    const segments: Array<Record<string, unknown>> = [];
    let projectAttempts = 0;
    let appendAttempts = 0;
    const createdBatches: Array<Array<Record<string, unknown>>> = [];
    const client = {
      async lookupConversationSourceArtifact() {
        if (!artifact) throw new MemoryApiError("not found", { status: 404 });
        return { artifact };
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        artifact = {
          id: randomUUID(),
          sessionId: capturedSessionId,
          sourceGenerationId,
          sourceComponentId: "main",
          providerCursorOffset: input.journalStartOffset,
          providerCursorLine: input.journalStartLine,
          journalStartOffset: input.journalStartOffset
        };
        return { artifact };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        appendAttempts += 1;
        if (appendAttempts === 1) {
          throw Object.assign(new Error("journal storage full"), {
            code: "ENOSPC"
          });
        }
        const bytes = Buffer.from(String(input.bytesBase64), "base64");
        segments.push({
          id: randomUUID(),
          sourceStartOffset: input.expectedProviderOffset,
          sourceEndOffset: input.sourceEndOffset,
          plaintextDigest: createHash("sha256").update(bytes).digest("hex"),
          plaintextSize: bytes.length
        });
        artifact = {
          ...artifact,
          id: artifactId,
          providerCursorOffset: input.sourceEndOffset,
          providerCursorLine: input.sourceEndLine
        };
        return { artifact };
      },
      async listConversationSourceSegments() {
        return { segments };
      },
      async createConversationItems(input: {
        items: Array<Record<string, unknown>>;
      }) {
        createdBatches.push(input.items);
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        projectAttempts += 1;
        if (projectAttempts === 1) throw new Error("memory API unavailable");
        return {};
      }
    } as unknown as MemoryApiClient;
    const state: {
      version: 2;
      activatedAt: string;
      cursors: Record<string, { messageCount: number; updatedAt: string }>;
    } = {
      version: 2,
      activatedAt: "2026-08-11T11:59:59.000Z",
      cursors: {}
    };
    const signal = {
      sourceSessionId,
      transcriptPath,
      cwd: "/tmp/project",
      observedAt: "2026-08-11T12:00:01.000Z"
    };

    await expect(
      processClaudeTranscriptSignal(client, state, signal, {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(claudeHome, "koed")
      })
    ).rejects.toMatchObject({ code: "ENOSPC" });
    expect(state.cursors).toEqual({});

    await expect(
      processClaudeTranscriptSignal(client, state, signal, {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(claudeHome, "koed")
      })
    ).rejects.toThrow("memory API unavailable");
    expect(state.cursors).toEqual({});

    await processClaudeTranscriptSignal(client, state, signal, {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(claudeHome, "koed")
    });

    expect(createdBatches).toHaveLength(2);
    expect(createdBatches[1]?.map((item) => item.canonicalItemKey)).toEqual(
      createdBatches[0]?.map((item) => item.canonicalItemKey)
    );
    expect(state.cursors[`${sourceSessionId}\u0000main`]?.messageCount).toBe(1);
  });

  it.each([
    ["PostToolUse", false],
    ["SessionEnd", false],
    ["Stop", true],
    ["SessionEnd", true]
  ] as const)(
    "keeps a %s signal while the final record is incomplete (partial JSON: %s)",
    async (hookEventName, partialJson) => {
      const { root, claudeHome, sourceSessionId, transcriptPath } = fixture();
      const user = {
        type: "user",
        uuid: randomUUID(),
        timestamp: "2026-08-11T12:00:00.000Z",
        message: { content: [{ type: "text", text: "First message" }] }
      };
      const assistant = {
        type: "assistant",
        uuid: randomUUID(),
        timestamp: "2026-08-11T12:00:01.000Z",
        message: { content: [{ type: "text", text: "Second message" }] }
      };
      const firstLine = `${JSON.stringify(user)}\n`;
      const lastLine = `${JSON.stringify(assistant)}\n`;
      const missingBytes = partialJson ? 4 : 1;
      fs.writeFileSync(
        transcriptPath,
        firstLine + lastLine.slice(0, -missingBytes)
      );
      getSessionMessages.mockResolvedValue(
        partialJson ? [user] : [user, assistant]
      );

      const env = {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(root, "koed"),
        MEMORY_CLAUDE_SOURCE_SET_QUIET_MS: "25",
        MEMORY_CLAUDE_TRANSCRIPT_DEBOUNCE_MS: "5000",
        MEMORY_CLAUDE_TRANSCRIPT_RETRY_BASE_MS: "30000"
      };
      const statePath = path.join(
        env.KOED_HOME,
        "state",
        "claude-transcript-watcher.json"
      );
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 2,
          activatedAt: "2026-08-11T11:59:59.000Z",
          cursors: {}
        })
      );
      const watcherState = (): ClaudeWatcherState =>
        JSON.parse(fs.readFileSync(statePath, "utf8")) as ClaudeWatcherState;
      const queuedSignals = () =>
        fs.readdirSync(claudeWatcherSignalDirectory(env));
      const cursorKey = `${sourceSessionId}\u0000main`;
      const artifact = {
        id: randomUUID(),
        sessionId: randomUUID(),
        sourceGenerationId: randomUUID(),
        sourceComponentId: "main",
        providerCursorOffset: 0,
        providerCursorLine: 0,
        journalStartOffset: 0
      };
      let registered = false;
      const segments: Array<{
        sourceStartOffset: number;
        sourceEndOffset: number;
        plaintextDigest: string;
        plaintextSize: number;
      }> = [];
      const projected: string[] = [];
      const client = {
        async lookupConversationSourceArtifact() {
          if (!registered)
            throw new MemoryApiError("not found", { status: 404 });
          return { artifact };
        },
        async ensureConversationSourceArtifact() {
          registered = true;
          return { artifact };
        },
        async appendConversationSourceSegment(
          _id: string,
          input: {
            sourceEndOffset: number;
            sourceEndLine: number;
            plaintextDigest: string;
            plaintextSize: number;
          }
        ) {
          segments.push({
            sourceStartOffset: artifact.providerCursorOffset,
            ...input
          });
          artifact.providerCursorOffset = input.sourceEndOffset;
          artifact.providerCursorLine = input.sourceEndLine;
          return { artifact };
        },
        async listConversationSourceSegments() {
          return { segments: segments.slice(-1) };
        },
        async createConversationItems(input: {
          items: Array<{ rawText?: string; sourceEventType: string }>;
        }) {
          return {
            items: input.items.map((item) => ({
              id: item.rawText ?? item.sourceEventType
            }))
          };
        },
        async projectConversationItems(input: {
          conversationItemIds: string[];
        }) {
          projected.push(...input.conversationItemIds);
          return {};
        },
        finalizeConversationSourceArtifact: vi.fn(async () => ({})),
        finalizeConversationSourceSet: vi.fn(async () => ({}))
      };
      const watcher = startClaudeTranscriptWatcher(
        client as unknown as MemoryApiClient,
        env
      );
      try {
        signalClaudeTranscriptWatcher(env, {
          sourceSessionId,
          transcriptPath,
          cwd: "/tmp/project",
          hookEventName
        });
        const [signalFile] = queuedSignals();
        expect(signalFile).toMatch(/\.json$/);
        await watcher.scanNow();
        expect(projected).toEqual(["First message"]);
        expect(queuedSignals()).toEqual([signalFile]);
        expect(watcherState().cursors).toMatchObject({
          [cursorKey]: { messageCount: 1 }
        });
        expect(artifact.providerCursorOffset).toBe(
          Buffer.byteLength(firstLine)
        );
        expect(client.finalizeConversationSourceSet).not.toHaveBeenCalled();

        fs.appendFileSync(transcriptPath, lastLine.slice(-missingBytes));
        getSessionMessages.mockResolvedValue([user, assistant]);
        await watcher.scanNow();
        expect(queuedSignals()).toEqual([]);
        await watcher.scanNow();
        expect(watcherState().cursors).toMatchObject({
          [cursorKey]: { messageCount: 2 }
        });
        expect(artifact.providerCursorOffset).toBe(
          fs.statSync(transcriptPath).size
        );
        expect(projected).toEqual([
          "First message",
          "Second message",
          ...(hookEventName === "PostToolUse" ? [] : ["turn_completed"])
        ]);
        expect(client.finalizeConversationSourceSet).toHaveBeenCalledTimes(
          hookEventName === "SessionEnd" ? 1 : 0
        );
      } finally {
        await watcher.stop();
      }
    }
  );

  it("waits for the provider transcript timestamp instead of inventing one", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const transcriptId = randomUUID();
    const sdkMessageId = randomUUID();
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        uuid: transcriptId,
        timestamp: "2026-08-11T12:00:00.000Z",
        type: "user"
      })}\n`
    );
    getSessionMessages.mockResolvedValue([
      {
        type: "user",
        uuid: sdkMessageId,
        message: { content: [{ type: "text", text: "Not flushed yet" }] }
      }
    ]);
    const capturedSessionId = randomUUID();
    const state = {
      version: 2 as const,
      activatedAt: "2026-08-11T11:59:59.000Z",
      cursors: {}
    };
    const client = {
      async lookupConversationSourceArtifact() {
        throw new MemoryApiError("not found", { status: 404 });
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        return {
          artifact: {
            id: randomUUID(),
            sessionId: capturedSessionId,
            sourceGenerationId: randomUUID(),
            sourceComponentId: "main",
            providerCursorOffset: input.journalStartOffset,
            providerCursorLine: input.journalStartLine,
            journalStartOffset: input.journalStartOffset
          }
        };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        return {
          artifact: {
            id: artifactId,
            sessionId: capturedSessionId,
            sourceComponentId: "main",
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine,
            journalStartOffset: 0
          }
        };
      }
    } as unknown as MemoryApiClient;

    await expect(
      processClaudeTranscriptSignal(
        client,
        state,
        {
          sourceSessionId,
          transcriptPath,
          cwd: "/tmp/project"
        },
        {
          CLAUDE_CONFIG_DIR: claudeHome,
          KOED_HOME: path.join(claudeHome, "koed")
        }
      )
    ).rejects.toThrow(`claude_source_timestamp_missing:${sdkMessageId}`);
    expect(state.cursors).toEqual({});
  });

  it("quarantines malformed hook signals instead of retrying them forever", async () => {
    const { root, claudeHome } = fixture();
    const koedHome = path.join(root, ".koed");
    const signalDirectory = path.join(
      koedHome,
      "run",
      "claude-transcript-signals"
    );
    fs.mkdirSync(signalDirectory, { recursive: true });
    const signalPath = path.join(signalDirectory, "broken.json");
    fs.writeFileSync(signalPath, "{not-json", { mode: 0o600 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const watcher = startClaudeTranscriptWatcher({} as MemoryApiClient, {
      KOED_HOME: koedHome,
      CLAUDE_CONFIG_DIR: claudeHome
    });

    try {
      await watcher.scanNow();
      expect(fs.existsSync(signalPath)).toBe(false);
      expect(fs.existsSync(`${signalPath}.invalid`)).toBe(true);
      await watcher.scanNow();
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      await watcher.stop();
      error.mockRestore();
    }
  });

  it("contains transient project refresh failures and recovers on a later scan", async () => {
    const { root, claudeHome, sourceSessionId, transcriptPath } = fixture();
    const messageId = randomUUID();
    const timestamp = new Date(Date.now() + 2_000);
    const source = `${JSON.stringify({
      type: "user",
      uuid: messageId,
      sessionId: sourceSessionId,
      cwd: "/tmp/project",
      timestamp: timestamp.toISOString()
    })}\n`;
    fs.writeFileSync(transcriptPath, source);
    fs.utimesSync(transcriptPath, timestamp, timestamp);
    getSessionMessages.mockResolvedValue([]);
    const projectsHome = path.join(claudeHome, "projects");
    filesystemRace.failReaddirPath = projectsHome;
    filesystemRace.remainingFailures = 1;
    const refreshErrors: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    const error = vi.spyOn(console, "error").mockImplementation((message) => {
      if (String(message).includes("project watcher refresh")) {
        refreshErrors.push(message);
      }
    });
    let appendCount = 0;
    const capturedSessionId = randomUUID();
    const client = {
      async lookupConversationSourceArtifact() {
        throw new MemoryApiError("not found", { status: 404 });
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        return {
          artifact: {
            id: "recovered-artifact",
            sessionId: capturedSessionId,
            sourceGenerationId: randomUUID(),
            sourceComponentId: "main",
            providerCursorOffset: input.journalStartOffset,
            providerCursorLine: input.journalStartLine,
            journalStartOffset: input.journalStartOffset
          }
        };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        appendCount += 1;
        return {
          artifact: {
            id: artifactId,
            sessionId: capturedSessionId,
            sourceGenerationId: randomUUID(),
            sourceComponentId: "main",
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine,
            journalStartOffset: 0
          }
        };
      }
    } as unknown as MemoryApiClient;
    const watcher = startClaudeTranscriptWatcher(client, {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(root, "koed"),
      MEMORY_CLAUDE_TRANSCRIPT_DEBOUNCE_MS: "25",
      MEMORY_CLAUDE_TRANSCRIPT_RETRY_BASE_MS: "100",
      MEMORY_CLAUDE_TRANSCRIPT_RETRY_MAX_MS: "100"
    });

    try {
      await vi.waitFor(() => expect(refreshErrors).toHaveLength(1), {
        timeout: 2_000,
        interval: 20
      });
      await vi.waitFor(() => expect(appendCount).toBe(1), {
        timeout: 2_000,
        interval: 20
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
    } finally {
      await watcher.stop();
      error.mockRestore();
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("waits for a stable complete source set before SessionEnd finalization", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const userId = randomUUID();
    const assistantId = randomUUID();
    fs.writeFileSync(
      transcriptPath,
      [
        {
          uuid: userId,
          timestamp: "2026-08-11T12:00:00.000Z",
          type: "user"
        },
        {
          uuid: assistantId,
          timestamp: "2026-08-11T12:00:01.000Z",
          type: "assistant"
        }
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n"
    );
    const userMessage = {
      type: "user",
      uuid: userId,
      message: { content: [{ type: "text", text: "Finish safely" }] }
    };
    const assistantMessage = {
      type: "assistant",
      uuid: assistantId,
      message: { content: [{ type: "text", text: "Finished" }] }
    };
    getSessionMessages
      .mockResolvedValueOnce([userMessage])
      .mockResolvedValueOnce([userMessage, assistantMessage])
      .mockResolvedValueOnce([userMessage, assistantMessage]);
    const capturedSessionId = randomUUID();
    const sourceGenerationId = randomUUID();
    const finalizations: string[] = [];
    const client = {
      async lookupConversationSourceArtifact() {
        throw new MemoryApiError("not found", { status: 404 });
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        return {
          artifact: {
            id: "artifact-main",
            sessionId: capturedSessionId,
            sourceGenerationId,
            sourceComponentId: input.sourceComponentId,
            providerCursorOffset: input.journalStartOffset,
            providerCursorLine: input.journalStartLine,
            journalStartOffset: input.journalStartOffset
          }
        };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        return {
          artifact: {
            id: artifactId,
            sessionId: capturedSessionId,
            sourceGenerationId,
            sourceComponentId: "main",
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine,
            journalStartOffset: 0
          }
        };
      },
      async createConversationItems(input: {
        items: Array<Record<string, unknown>>;
      }) {
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        return {};
      },
      async finalizeConversationSourceArtifact(id: string) {
        finalizations.push(id);
        return {};
      },
      async finalizeConversationSourceSet(id: string) {
        finalizations.push(id);
        return {};
      }
    } as unknown as MemoryApiClient;

    await processClaudeTranscriptSignal(
      client,
      {
        version: 2,
        activatedAt: "2026-08-11T11:59:59.000Z",
        cursors: {}
      },
      {
        sourceSessionId,
        transcriptPath,
        cwd: "/tmp/project",
        hookEventName: "SessionEnd",
        observedAt: "2026-08-11T12:00:02.000Z"
      },
      {
        CLAUDE_CONFIG_DIR: claudeHome,
        MEMORY_CLAUDE_SOURCE_SET_QUIET_MS: "25",
        KOED_HOME: path.join(claudeHome, "koed"),
        MEMORY_CLAUDE_SOURCE_SET_STABILIZATION_TIMEOUT_MS: "100"
      }
    );

    expect(getSessionMessages).toHaveBeenCalledTimes(3);
    expect(finalizations).toEqual(["artifact-main", sourceGenerationId]);
  });

  it.each([false, true])(
    "registers auxiliary components after the main historical source (oversized record: %s)",
    async (oversizedRecord) => {
      const { claudeHome, sourceSessionId, transcriptPath } = fixture();
      const agentId = "historical-researcher";
      const subagentDirectory = path.join(
        path.dirname(transcriptPath),
        sourceSessionId,
        "subagents"
      );
      const subagentPath = path.join(
        subagentDirectory,
        `agent-${agentId}.jsonl`
      );
      fs.mkdirSync(subagentDirectory, { recursive: true });
      const mainId = randomUUID();
      const subagentId = randomUUID();
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          uuid: mainId,
          sessionId: sourceSessionId,
          cwd: "/tmp/project",
          timestamp: "2026-08-11T12:00:00.000Z",
          type: "user"
        })}\n`
      );
      const mainPrefixBytes = fs.statSync(transcriptPath).size;
      const oversizedLine = oversizedRecord
        ? `${JSON.stringify({
            type: "assistant",
            message: { content: "x".repeat(16 * 1024 * 1024) }
          })}\n`
        : "";
      fs.appendFileSync(transcriptPath, oversizedLine);
      fs.writeFileSync(
        subagentPath,
        `${JSON.stringify({
          uuid: subagentId,
          sessionId: sourceSessionId,
          cwd: "/tmp/project",
          timestamp: "2026-08-11T12:00:01.000Z",
          type: "assistant"
        })}\n`
      );
      getSessionMessages.mockResolvedValue([]);
      listSubagents.mockResolvedValue([agentId]);
      getSubagentMessages.mockResolvedValue([]);

      const operations: string[] = [];
      const capturedSessionId = randomUUID();
      const sourceGenerationId = randomUUID();
      const artifacts = new Map<string, Record<string, unknown>>();
      const client = {
        async lookupConversationSourceArtifact(input: {
          sourceComponentId: string;
        }) {
          const artifact = artifacts.get(input.sourceComponentId);
          if (!artifact) throw new MemoryApiError("not found", { status: 404 });
          return { artifact };
        },
        async ensureConversationSourceArtifact(input: Record<string, unknown>) {
          const componentId = String(input.sourceComponentId);
          if (componentId !== "main" && !artifacts.has("main")) {
            throw new Error("Conversation source parent component not found");
          }
          operations.push(`ensure:${componentId}`);
          const artifact = {
            id: `artifact-${componentId}`,
            sessionId: capturedSessionId,
            sourceGenerationId,
            sourceComponentId: componentId,
            providerCursorOffset: 0,
            providerCursorLine: 0,
            journalStartOffset: 0
          };
          artifacts.set(componentId, artifact);
          return { artifact };
        },
        async appendConversationSourceSegment(
          artifactId: string,
          input: Record<string, unknown>
        ) {
          const componentId = artifactId.replace("artifact-", "");
          operations.push(`append:${componentId}`);
          const artifact = {
            ...artifacts.get(componentId),
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine
          };
          artifacts.set(componentId, artifact);
          return { artifact };
        }
      } as unknown as MemoryApiClient;

      const registered = await registerClaudeHistoricalTranscriptSources(
        client,
        {
          sourceSessionId,
          transcriptPath,
          cwd: "/tmp/project",
          hookEventName: "HistoricalImport"
        },
        {
          CLAUDE_CONFIG_DIR: claudeHome,
          KOED_HOME: path.join(claudeHome, "koed")
        }
      );

      expect(operations).toEqual([
        "ensure:main",
        "append:main",
        `ensure:subagent.${agentId}`,
        `append:subagent.${agentId}`
      ]);
      expect(registered.map((artifact) => artifact.sourceComponentId)).toEqual([
        "main",
        `subagent.${agentId}`
      ]);
      expect(registered[0]).toMatchObject({
        providerCursorOffset: mainPrefixBytes,
        providerCursorLine: 1,
        registrationFrontierOffset: mainPrefixBytes + oversizedLine.length,
        ...(oversizedRecord
          ? { registrationFailureReason: "claude_transcript_record_too_large" }
          : {})
      });
      expect(fs.statSync(transcriptPath).size).toBe(
        mainPrefixBytes + oversizedLine.length
      );
    }
  );

  it("journals and projects Claude subagent sidechains as separate source components", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const projectDirectory = path.dirname(transcriptPath);
    const agentId = "researcher-1";
    const subagentDirectory = path.join(
      projectDirectory,
      sourceSessionId,
      "subagents"
    );
    const subagentPath = path.join(subagentDirectory, `agent-${agentId}.jsonl`);
    fs.mkdirSync(subagentDirectory, { recursive: true });
    const mainId = randomUUID();
    const subagentId = randomUUID();
    const mainRecord = {
      uuid: mainId,
      sessionId: sourceSessionId,
      cwd: "/tmp/project",
      timestamp: "2026-08-11T12:00:00.000Z",
      type: "user"
    };
    const subagentRecord = {
      uuid: subagentId,
      sessionId: sourceSessionId,
      cwd: "/tmp/project",
      timestamp: "2026-08-11T12:00:01.000Z",
      type: "assistant",
      agentId
    };
    fs.writeFileSync(transcriptPath, `${JSON.stringify(mainRecord)}\n`);
    fs.writeFileSync(subagentPath, `${JSON.stringify(subagentRecord)}\n`);
    getSessionMessages.mockResolvedValue([
      {
        type: "user",
        uuid: mainId,
        message: { content: [{ type: "text", text: "Investigate" }] }
      }
    ]);
    listSubagents.mockResolvedValue([agentId]);
    getSubagentMessages.mockResolvedValue([
      {
        type: "assistant",
        uuid: subagentId,
        message: { content: [{ type: "text", text: "Subagent result" }] },
        parent_agent_id: null,
        parent_tool_use_id: "task-1"
      }
    ]);
    const ensured: Array<Record<string, unknown>> = [];
    const createdItems: Array<Record<string, unknown>> = [];
    const sourceGenerationId = randomUUID();
    const capturedSessionId = randomUUID();
    const componentByArtifactId = new Map<string, unknown>();
    const client = {
      async lookupConversationSourceArtifact() {
        throw new MemoryApiError("not found", { status: 404 });
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        ensured.push(input);
        const id = randomUUID();
        componentByArtifactId.set(id, input.sourceComponentId);
        return {
          artifact: {
            id,
            sessionId: capturedSessionId,
            sourceGenerationId,
            sourceComponentId: input.sourceComponentId,
            providerCursorOffset: input.journalStartOffset,
            providerCursorLine: input.journalStartLine,
            journalStartOffset: input.journalStartOffset
          }
        };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        return {
          artifact: {
            id: artifactId,
            sessionId: capturedSessionId,
            sourceGenerationId,
            sourceComponentId: componentByArtifactId.get(artifactId),
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine,
            journalStartOffset: 0
          }
        };
      },
      async createConversationItems(input: {
        items: Record<string, unknown>[];
      }) {
        createdItems.push(...input.items);
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        return {};
      }
    } as unknown as MemoryApiClient;

    await processClaudeTranscriptSignal(
      client,
      {
        version: 2,
        activatedAt: "2026-08-11T11:59:59.000Z",
        cursors: {}
      },
      {
        sourceSessionId,
        transcriptPath,
        cwd: "/tmp/project",
        observedAt: "2026-08-11T12:00:02.000Z"
      },
      {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(claudeHome, "koed")
      }
    );

    expect(ensured).toEqual([
      expect.objectContaining({
        sourceComponentId: "main",
        sourceComponentRole: "primary",
        parentSourceComponentId: null
      }),
      expect.objectContaining({
        sourceComponentId: `subagent.${agentId}`,
        sourceComponentRole: "auxiliary",
        parentSourceComponentId: "main"
      })
    ]);
    expect(
      createdItems.map(
        (item) => (item.metadata as Record<string, unknown>).sourceComponentId
      )
    ).toEqual(["main", `subagent.${agentId}`]);
  });

  it("rolls a finalized Claude source set into one coordinated successor generation", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const agentId = "resume-agent";
    const subagentDirectory = path.join(
      path.dirname(transcriptPath),
      sourceSessionId,
      "subagents"
    );
    const subagentPath = path.join(subagentDirectory, `agent-${agentId}.jsonl`);
    fs.mkdirSync(subagentDirectory, { recursive: true });
    const userId = randomUUID();
    const resumedAssistantId = randomUUID();
    const subagentId = randomUUID();
    const firstMainLine = `${JSON.stringify({
      uuid: userId,
      sessionId: sourceSessionId,
      cwd: "/tmp/project",
      timestamp: "2026-08-11T12:00:00.000Z",
      type: "user"
    })}\n`;
    const resumedMainLine = `${JSON.stringify({
      uuid: resumedAssistantId,
      sessionId: sourceSessionId,
      cwd: "/tmp/project",
      timestamp: "2026-08-11T12:00:02.000Z",
      type: "assistant"
    })}\n`;
    const auxiliaryLine = `${JSON.stringify({
      uuid: subagentId,
      sessionId: sourceSessionId,
      cwd: "/tmp/project",
      timestamp: "2026-08-11T12:00:01.000Z",
      type: "assistant"
    })}\n`;
    fs.writeFileSync(transcriptPath, firstMainLine + resumedMainLine);
    fs.writeFileSync(subagentPath, auxiliaryLine);
    const userMessage = {
      type: "user",
      uuid: userId,
      message: { content: [{ type: "text", text: "Before SessionEnd" }] }
    };
    const resumedAssistantMessage = {
      type: "assistant",
      uuid: resumedAssistantId,
      message: { content: [{ type: "text", text: "After resume" }] }
    };
    getSessionMessages.mockResolvedValue([
      userMessage,
      resumedAssistantMessage
    ]);
    listSubagents.mockResolvedValue([agentId]);
    getSubagentMessages.mockResolvedValue([
      {
        type: "assistant",
        uuid: subagentId,
        message: { content: [{ type: "text", text: "Prior sidechain" }] },
        parent_agent_id: null,
        parent_tool_use_id: "task-1"
      }
    ]);

    const capturedSessionId = randomUUID();
    const parentGenerationId = randomUUID();
    const parentMain = {
      id: "parent-main",
      sessionId: capturedSessionId,
      sourceGenerationId: parentGenerationId,
      sourceComponentId: "main",
      sourceComponentRole: "primary" as const,
      parentSourceComponentId: null,
      lifecycle: "finalized" as const,
      closureHash: "a".repeat(64),
      sourceSetFinalizedAt: "2026-08-11T12:00:01.500Z",
      providerCursorOffset: Buffer.byteLength(firstMainLine),
      providerCursorLine: 1,
      journalStartOffset: 0
    };
    const parentAuxiliary = {
      id: "parent-auxiliary",
      sessionId: capturedSessionId,
      sourceGenerationId: parentGenerationId,
      sourceComponentId: `subagent.${agentId}`,
      sourceComponentRole: "auxiliary" as const,
      parentSourceComponentId: "main",
      lifecycle: "finalized" as const,
      closureHash: "b".repeat(64),
      sourceSetFinalizedAt: null,
      providerCursorOffset: Buffer.byteLength(auxiliaryLine),
      providerCursorLine: 1,
      journalStartOffset: 0
    };
    const parents = [parentMain, parentAuxiliary];
    const latest = new Map<string, Record<string, unknown>>(
      parents.map((artifact) => [artifact.sourceComponentId, artifact])
    );
    const successorCalls: Array<{
      parentId: string;
      input: {
        expectedParentClosureHash: string;
        sourceGenerationId: string;
        originKeyId: string;
      };
    }> = [];
    const appended: Array<{
      artifactId: string;
      expectedProviderOffset: number;
      sourceEndOffset: number;
    }> = [];
    const createdItems: Array<Record<string, unknown>> = [];
    let auxiliaryAttempts = 0;
    const client = {
      async lookupConversationSourceArtifact(input: {
        sourceComponentId: string;
      }) {
        const artifact = latest.get(input.sourceComponentId);
        if (!artifact) throw new MemoryApiError("not found", { status: 404 });
        return { artifact };
      },
      async listConversationSourceGenerationComponents(id: string) {
        expect(id).toBe(parentGenerationId);
        return {
          components: parents.map((artifact) => ({ artifact }))
        };
      },
      async createConversationSourceSuccessorGeneration(
        parentId: string,
        input: {
          expectedParentClosureHash: string;
          sourceGenerationId: string;
          originKeyId: string;
        }
      ) {
        successorCalls.push({ parentId, input });
        const parent = parents.find((artifact) => artifact.id === parentId)!;
        if (parent.sourceComponentId !== "main" && auxiliaryAttempts++ === 0) {
          throw new Error("transient successor creation failure");
        }
        const artifact = {
          ...parent,
          id: `successor-${parent.sourceComponentId}`,
          sourceGenerationId: input.sourceGenerationId,
          lifecycle: "active",
          closureHash: null,
          sourceSetFinalizedAt: null,
          journalStartOffset: parent.providerCursorOffset,
          priorGenerationClosure: {
            sourceGenerationId: parentGenerationId,
            contentDigest: parent.closureHash,
            closedAt: "2026-08-11T12:00:01.500Z"
          }
        };
        latest.set(parent.sourceComponentId, artifact);
        if (parent.sourceComponentId !== "main") {
          throw new MemoryApiError("successor already exists", { status: 409 });
        }
        return { artifact };
      },
      async getConversationSourceArtifactByGeneration(
        generationId: string,
        componentId: string
      ) {
        const artifact = latest.get(componentId);
        if (artifact?.sourceGenerationId !== generationId) {
          throw new MemoryApiError("not found", { status: 404 });
        }
        return { artifact };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        appended.push({
          artifactId,
          expectedProviderOffset: Number(input.expectedProviderOffset),
          sourceEndOffset: Number(input.sourceEndOffset)
        });
        const componentId = [...latest.entries()].find(
          ([, artifact]) => artifact.id === artifactId
        )?.[0];
        const artifact = {
          ...latest.get(componentId!),
          providerCursorOffset: input.sourceEndOffset,
          providerCursorLine: input.sourceEndLine
        };
        latest.set(componentId!, artifact);
        return { artifact };
      },
      async createConversationItems(input: {
        items: Array<Record<string, unknown>>;
      }) {
        createdItems.push(...input.items);
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        return {};
      }
    } as unknown as MemoryApiClient;
    const state = {
      version: 2 as const,
      activatedAt: "2026-08-11T11:59:59.000Z",
      cursors: {
        [`${sourceSessionId}\u0000main`]: {
          messageCount: 1,
          updatedAt: "2026-08-11T12:00:01.500Z"
        },
        [`${sourceSessionId}\u0000subagent.${agentId}`]: {
          messageCount: 1,
          updatedAt: "2026-08-11T12:00:01.500Z"
        }
      }
    };

    const signal = {
      sourceSessionId,
      transcriptPath,
      cwd: "/tmp/project",
      hookEventName: "UserPromptSubmit" as const,
      observedAt: "2026-08-11T12:00:02.000Z"
    };
    await expect(
      processClaudeTranscriptSignal(client, state, signal, {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(claudeHome, "koed")
      })
    ).rejects.toThrow("transient successor creation failure");
    expect(latest.get("main")).toMatchObject({ lifecycle: "active" });
    expect(state.cursors[`${sourceSessionId}\u0000main`]?.messageCount).toBe(1);

    await processClaudeTranscriptSignal(client, state, signal, {
      CLAUDE_CONFIG_DIR: claudeHome,
      KOED_HOME: path.join(claudeHome, "koed")
    });

    expect(successorCalls.map((call) => call.parentId)).toEqual([
      "parent-main",
      "parent-auxiliary",
      "parent-auxiliary"
    ]);
    expect(
      new Set(successorCalls.map((call) => call.input.sourceGenerationId)).size
    ).toBe(1);
    expect(successorCalls[0]?.input.originKeyId).not.toBe(
      successorCalls[1]?.input.originKeyId
    );
    expect(latest.get(`subagent.${agentId}`)).toMatchObject({
      sourceComponentRole: "auxiliary",
      parentSourceComponentId: "main",
      priorGenerationClosure: {
        sourceGenerationId: parentGenerationId,
        contentDigest: parentAuxiliary.closureHash
      }
    });
    expect(appended).toEqual([
      {
        artifactId: "successor-main",
        expectedProviderOffset: Buffer.byteLength(firstMainLine),
        sourceEndOffset: Buffer.byteLength(firstMainLine + resumedMainLine)
      }
    ]);
    expect(createdItems.map((item) => item.rawText)).toEqual(["After resume"]);
    expect(state.cursors[`${sourceSessionId}\u0000main`]?.messageCount).toBe(2);
  });

  it("holds an incomplete trailing record until Claude finishes writing it", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const userId = randomUUID();
    const complete = `${JSON.stringify({
      uuid: userId,
      timestamp: "2026-08-11T12:00:00.000Z",
      type: "user"
    })}\n`;
    fs.writeFileSync(transcriptPath, `${complete}{"uuid":"partial`);
    getSessionMessages.mockResolvedValue([
      {
        type: "user",
        uuid: userId,
        message: { content: [{ type: "text", text: "Question" }] }
      }
    ]);
    let appended = Buffer.alloc(0);
    const capturedSessionId = randomUUID();
    const client = {
      async lookupConversationSourceArtifact() {
        throw new MemoryApiError("not found", { status: 404 });
      },
      async ensureConversationSourceArtifact(input: Record<string, unknown>) {
        return {
          artifact: {
            id: randomUUID(),
            sessionId: capturedSessionId,
            sourceGenerationId: randomUUID(),
            sourceComponentId: input.sourceComponentId,
            providerCursorOffset: input.journalStartOffset,
            providerCursorLine: input.journalStartLine,
            journalStartOffset: input.journalStartOffset
          }
        };
      },
      async appendConversationSourceSegment(
        artifactId: string,
        input: Record<string, unknown>
      ) {
        appended = Buffer.from(String(input.bytesBase64), "base64");
        return {
          artifact: {
            id: artifactId,
            sessionId: capturedSessionId,
            providerCursorOffset: input.sourceEndOffset,
            providerCursorLine: input.sourceEndLine,
            journalStartOffset: 0
          }
        };
      },
      async createConversationItems(input: {
        items: Record<string, unknown>[];
      }) {
        return {
          items: input.items.map((item) => ({ ...item, id: randomUUID() }))
        };
      },
      async projectConversationItems() {
        return {};
      }
    } as unknown as MemoryApiClient;

    await processClaudeTranscriptSignal(
      client,
      {
        version: 2,
        activatedAt: "2026-08-11T11:59:59.000Z",
        cursors: {}
      },
      {
        sourceSessionId,
        transcriptPath,
        cwd: "/tmp/project",
        observedAt: "2026-08-11T12:00:01.000Z"
      },
      {
        CLAUDE_CONFIG_DIR: claudeHome,
        KOED_HOME: path.join(claudeHome, "koed")
      }
    );

    expect(appended.equals(Buffer.from(complete))).toBe(true);
  });

  it("rejects mutation of source bytes that were already journaled", async () => {
    const { claudeHome, sourceSessionId, transcriptPath } = fixture();
    const source = `${JSON.stringify({
      uuid: randomUUID(),
      timestamp: "2026-08-11T12:00:00.000Z",
      type: "user"
    })}\n`;
    fs.writeFileSync(transcriptPath, source);
    getSessionMessages.mockResolvedValue([]);
    const capturedSessionId = randomUUID();
    const client = {
      async lookupConversationSourceArtifact() {
        return {
          artifact: {
            id: randomUUID(),
            sessionId: capturedSessionId,
            providerCursorOffset: Buffer.byteLength(source),
            providerCursorLine: 1,
            journalStartOffset: 0
          }
        };
      },
      async listConversationSourceSegments() {
        return {
          segments: [
            {
              id: randomUUID(),
              sourceStartOffset: 0,
              sourceEndOffset: Buffer.byteLength(source),
              plaintextDigest: "0".repeat(64),
              plaintextSize: Buffer.byteLength(source)
            }
          ]
        };
      }
    } as unknown as MemoryApiClient;

    await expect(
      processClaudeTranscriptSignal(
        client,
        {
          version: 2,
          activatedAt: "2026-08-11T11:59:59.000Z",
          cursors: {}
        },
        {
          sourceSessionId,
          transcriptPath,
          cwd: "/tmp/project"
        },
        {
          CLAUDE_CONFIG_DIR: claudeHome,
          KOED_HOME: path.join(claudeHome, "koed")
        }
      )
    ).rejects.toThrow("claude_transcript_append_only_identity_violation");
  });

  it("rejects a hook-selected transcript outside the configured Claude home", async () => {
    const { root, claudeHome, sourceSessionId } = fixture();
    const transcriptPath = path.join(root, `${sourceSessionId}.jsonl`);
    fs.writeFileSync(transcriptPath, "{}\n");

    await expect(
      processClaudeTranscriptSignal(
        {} as MemoryApiClient,
        {
          version: 2,
          activatedAt: "2026-08-11T11:59:59.000Z",
          cursors: {}
        },
        {
          sourceSessionId,
          transcriptPath,
          cwd: "/tmp/project"
        },
        {
          CLAUDE_CONFIG_DIR: claudeHome,
          KOED_HOME: path.join(claudeHome, "koed")
        }
      )
    ).rejects.toThrow("claude_transcript_outside_config_home");
    expect(getSessionMessages).not.toHaveBeenCalled();
  });
});
