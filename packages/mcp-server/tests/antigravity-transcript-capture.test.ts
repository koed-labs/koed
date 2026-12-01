import { randomUUID } from "node:crypto";
import type { ConversationSourceRewriteFrontier } from "@koed-labs/shared";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { captureAntigravityTranscript } from "../src/antigravity-transcript-capture.js";
import type { RawConversationItemRequest } from "../src/conversation-source-types.js";
import { MemoryApiError, type MemoryApiClient } from "../src/index.js";

const externalSessionId = "39bdf04f-2008-4129-a62b-256e1a05ac52";
const sessionId = "89ca91e9-8552-4db2-ad82-ff8590201cf5";
const consentAt = "2026-12-01T10:02:32.000Z";
type SourceStart = {
  journalStartOffset: number;
  journalStartLine: number;
  liveStartOffset: number;
  liveStartLine: number;
  sourceFingerprint: string;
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
  const home = await mkdtemp(path.join(os.tmpdir(), "antigravity-capture-"));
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
    lookupConversationSourceArtifact: vi.fn(async () => {
      if (!artifacts.length)
        throw new MemoryApiError("not found", { status: 404 });
      return { artifact: artifacts.at(-1) };
    }),
    getEffectiveCapturePolicy: vi.fn(async () => ({
      policy: {
        captureState: "enabled",
        paused: capture.paused,
        visibility: "personal",
        captureNotBefore: capture.captureNotBefore
      }
    })),
    ensureConversationSourceArtifact: vi.fn(async (input: SourceStart) =>
      addArtifact(input)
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
        const artifact = artifacts.at(-1)!;
        expect(id).toBe(artifact.id);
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
  const pass = (sourceEndOffset?: number) =>
    captureAntigravityTranscript({
      client: client as unknown as MemoryApiClient,
      home,
      cwd,
      externalSessionId,
      surface,
      sourceEndOffset,
      readConsent: () => (capture.connected ? capture.consent : null)
    });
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
      .map((item) => item.rawText);
  return { home, cwd, file, pass, client, capture, retained, projected };
};

describe.skipIf(process.platform === "win32")(
  "Antigravity live Capture pass",
  () => {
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
        expect(await pass(completedOffset)).toBe(false);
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
        expect(await pass()).toBe(true);
        expect(client.ensureConversationSourceArtifact).toHaveBeenCalledWith(
          expect.objectContaining({
            journalStartOffset: Buffer.byteLength(first),
            journalStartLine: 1
          })
        );
        expect(retained()).toBe(second);
        await appendFile(file, third.slice(-3));
        expect(await pass()).toBe(true);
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

    it("replays the verified segment after Projection failure without appending again", () =>
      fixture(async ({ pass, file, client }) => {
        await writeFile(
          file,
          line({ index: 0, seconds: 2, text: "A durable request" })
        );
        client.projectConversationItems.mockRejectedValueOnce(
          new Error("test interruption")
        );
        await expect(pass()).rejects.toThrow("test interruption");
        expect(client.advanceConversationSourceCursor).not.toHaveBeenCalled();
        expect(await pass()).toBe(true);
        expect(client.appendConversationSourceSegment).toHaveBeenCalledTimes(1);
        expect(client.createConversationItems.mock.calls[0]).toEqual(
          client.createConversationItems.mock.calls[1]
        );
        expect(client.advanceConversationSourceCursor).toHaveBeenCalledTimes(1);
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
        expect(await pass()).toBe(true);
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
