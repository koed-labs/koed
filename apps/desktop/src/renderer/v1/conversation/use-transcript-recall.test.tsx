// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PersonalDesktopConversationRecallData } from "@koed-labs/shared/personal-desktop";
import type {
  DesktopConversationEvent,
  DesktopConversationTimelineItem
} from "../../../desktop-conversation.js";
import { useTranscriptRecall } from "./use-transcript-recall.js";

const id = (index: number) =>
  `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;
const timestamp = "2026-12-04T09:00:00Z";
const row = (
  index: number,
  overrides: Partial<DesktopConversationEvent> = {}
): DesktopConversationTimelineItem => {
  const event: DesktopConversationEvent = {
    id: id(index),
    actor: "user",
    eventType: "message",
    timestamp,
    sourceEventTime: timestamp,
    sourceSequence: index,
    contentPreview: "Captured message",
    invalidatedAt: null,
    metadata: {},
    ...overrides
  };
  return { kind: "event", id: event.id, timestamp, event };
};
const response = (ids?: string[]): PersonalDesktopConversationRecallData => ({
  indexAvailable: true,
  conversations: [
    {
      sessionId: id(400),
      latestCapture: null,
      latestSearchableAt: null,
      captureCount: 3,
      searchableCaptureCount: 2,
      lcmCaptureCount: 0,
      memoryEvents: [],
      lcmSummaries: [],
      memoryQuestions: [],
      ...(ids && {
        transcriptCoverage: ids.map((id, index) => ({
          id,
          searchable: index > 0
        }))
      })
    }
  ]
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let latest: ReturnType<typeof useTranscriptRecall>;
type HookProps = Parameters<typeof useTranscriptRecall>[0];

function Probe(props: HookProps) {
  latest = useTranscriptRecall(props);
  return null;
}

const render = (props: HookProps) =>
  act(async () => root.render(<Probe {...props} />));
const settle = () => act(async () => vi.advanceTimersByTimeAsync(200));

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it("batches visible activity in bounded overlapping windows of captured messages", async () => {
  const messages = Array.from({ length: 150 }, (_, index) => row(index));
  const rows = [
    row(151, { actor: "tool" }),
    row(152, { eventType: "approval_activity" }),
    row(153, { responseStreaming: true }),
    row(154, { invalidatedAt: timestamp }),
    row(155, { id: "temporary-message" }),
    ...messages
  ];
  const load = vi.fn(async (ids: string[]) => response(ids.slice(0, 2)));
  const show = (index: number) =>
    act(async () => {
      const item = rows[index]!;
      latest.onVisibleRangeChange({
        startIndex: index,
        endIndex: index,
        startItem: item,
        endItem: item,
        visibleItems: [item]
      });
    });

  await render({ rows, load });
  await settle();
  expect(load.mock.calls[0]?.[0]).toEqual(
    messages.slice(0, 96).map(({ id }) => id)
  );
  expect(latest.coverage?.get(id(0))).toBe(false);
  expect(latest.coverage?.get(id(1))).toBe(true);
  expect(latest.coverage?.has(id(2))).toBe(false);
  expect(latest.recall?.captureCount).toBe(3);

  await show(31);
  await settle();
  expect(load).toHaveBeenCalledTimes(1);
  await show(77);
  await settle();
  expect(load.mock.calls[1]?.[0]).toEqual(
    messages.slice(32, 128).map(({ id }) => id)
  );
  expect(latest.coverage?.get(id(32))).toBe(false);
  expect(latest.coverage?.has(id(0))).toBe(false);
});

it("drops invalidated IDs and retains live coverage until the new revision settles", async () => {
  const load = vi.fn(async (ids: string[]) => response(ids));
  await render({ rows: [row(1), row(2)], load, revision: "initial" });
  await settle();
  expect(latest.coverage?.get(id(2))).toBe(true);

  const rows = [row(1), row(2, { invalidatedAt: timestamp })];
  await render({ rows, load, revision: "initial" });
  expect(latest.coverage?.has(id(2))).toBe(false);
  expect(latest.coverage?.has(id(1))).toBe(true);
  await settle();
  expect(load.mock.calls[1]?.[0]).toEqual([id(1)]);

  let completeRefresh!: (value: PersonalDesktopConversationRecallData) => void;
  load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        completeRefresh = resolve;
      })
  );
  await render({ rows, load, revision: "changed" });
  await settle();
  expect(load.mock.calls[2]?.[0]).toEqual([id(1)]);
  expect(latest.coverage?.get(id(1))).toBe(false);
  expect(latest.recall?.captureCount).toBe(3);
  const refreshed = response([id(1)]);
  refreshed.conversations[0]!.transcriptCoverage![0]!.searchable = true;
  await act(async () => completeRefresh(refreshed));
  expect(latest.coverage?.get(id(1))).toBe(true);
});

it("drops stale scoped reads and supports aggregate-only responses and failures", async () => {
  let completeFirst!: (value: PersonalDesktopConversationRecallData) => void;
  const first = vi.fn(
    () =>
      new Promise<PersonalDesktopConversationRecallData>((resolve) => {
        completeFirst = resolve;
      })
  );
  await render({ rows: [row(1)], load: first });
  await settle();

  const second = vi.fn(async () => response());
  await render({ rows: [], load: second });
  await act(async () => completeFirst(response([id(1)])));
  expect(latest.coverage).toBeUndefined();
  expect(latest.recall).toBeUndefined();
  await settle();
  expect(second).toHaveBeenCalledWith([]);
  expect(latest.coverage).toBeUndefined();
  expect(latest.recall?.captureCount).toBe(3);
  expect(latest.indexAvailable).toBe(true);

  const fail = vi.fn(async () => {
    throw new Error("Read failed");
  });
  await render({ rows: [row(1)], load: fail });
  await settle();
  expect(latest.recall).toBeNull();
  expect(latest.coverage).toBeUndefined();
});
