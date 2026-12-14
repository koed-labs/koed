// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  PersonalDesktopApi,
  RecallActivityDetail as Detail
} from "@koed-labs/shared/personal-desktop";
import { RecallActivityDetail } from "./RecallActivityDetail.js";

let root: Root;
let container: HTMLDivElement;
const originalAnimations = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "getAnimations"
);
beforeEach(() => {
  // happy-dom has no Web Animations API, which the shared ScrollArea uses.
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => []
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (originalAnimations)
    Object.defineProperty(
      Element.prototype,
      "getAnimations",
      originalAnimations
    );
  else delete (Element.prototype as Partial<Element>).getAnimations;
  vi.restoreAllMocks();
});

function fixture(query: string | null = "What did we decide?"): Detail {
  const usage = {
    coverage: "unavailable" as const,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
    totalTokens: null,
    recordedAttempts: 0,
    includesEstimates: false
  };
  return {
    question: {
      id: "00000000-0000-4000-8000-000000000001",
      query,
      queryTruncated: false,
      recordedAt: "2026-11-16T09:42:12Z",
      updatedAt: "2026-11-16T09:42:12Z",
      metadata: {
        version: 1,
        memoryStatus: "found",
        caller: { name: "codex-mcp-client", version: "0.71.0" }
      },
      searchDomain: "global",
      status: "answered",
      projectId: null,
      projectName: null,
      sessionId: "9dbf2ad1-a815-4fbc-9195-1d11f12c3b7e",
      usage
    },
    answer: "The recorded answer.",
    memoryStatus: "found",
    worker: null,
    model: null,
    searchCount: 1,
    expandCount: 2,
    candidateCount: 3,
    failure: null,
    evidence: [],
    citations: [],
    contentTruncated: false,
    usage: {
      ...usage,
      provenance: "unavailable",
      truncated: false,
      ambiguous: false,
      attempts: []
    }
  };
}

const tab = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (element) => element.textContent === name
  )!;
const panel = () =>
  document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!;
const select = async (name: string) => act(async () => tab(name).click());
const copyButton = () =>
  panel().querySelector<HTMLButtonElement>('button[aria-label^="Copy "]')!;
async function render(
  detail: Detail,
  writeClipboard = vi.fn(async (_text: string) => {})
) {
  const api = {
    loadRecallActivity: vi.fn(async () => detail)
  } as unknown as PersonalDesktopApi;
  await act(async () =>
    root.render(
      <RecallActivityDetail
        api={api}
        projects={[]}
        questionId={detail.question.id}
        revision={detail.question.updatedAt}
        onClose={vi.fn()}
        adapters={{ openExternal: vi.fn(), writeClipboard }}
      />
    )
  );
  return { writeClipboard };
}

it("opens Answer and moves all four record fields into Caller details before the full question", async () => {
  const detail = fixture();
  await render(detail);
  expect(
    [...document.querySelectorAll('[role="tab"]')].map(
      (element) => element.textContent
    )
  ).toEqual(["Answer", "Recall details", "Caller details", "Provider usage"]);
  expect(tab("Answer").getAttribute("aria-selected")).toBe("true");
  expect(panel().textContent).toContain(detail.answer);
  await select("Recall details");
  expect(
    panel().querySelector('[aria-label="Recorded counts"]')
  ).not.toBeNull();
  expect(panel().querySelector("dl[aria-label='Caller metadata']")).toBeNull();
  expect(panel().textContent).not.toContain("Calling AI Client");
  expect(panel().textContent).not.toContain(detail.question.id);
  await select("Caller details");
  expect(
    [...panel().querySelectorAll("dt")].map((element) => element.textContent)
  ).toEqual(["Calling AI Client", "Conversation", "Record", "Recorded at"]);
  expect(
    [...panel().querySelectorAll("dd")].map((element) => element.textContent)
  ).toEqual([
    "codex-mcp-client · 0.71.0",
    detail.question.sessionId,
    detail.question.id,
    new Date(detail.question.recordedAt).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "medium"
    })
  ]);
  expect(panel().querySelector("time")?.dateTime).toBe(
    detail.question.recordedAt
  );
  const metadata = panel().querySelector("dl")!;
  const question = panel().querySelector("section")!;
  expect(
    metadata.compareDocumentPosition(question) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});

it("caps only the header and preserves every character and paragraph in the displayed and copied question", async () => {
  const query =
    "  What prior decisions should guide this review?\n\n" +
    "Keep the original question and its paragraphs. ".repeat(100) +
    "\n\nThe final line.  ";
  const { writeClipboard } = await render(fixture(query));
  const title = document.querySelector(".recall-question-title")!;
  expect([...title.textContent!].length).toBeLessThanOrEqual(120);
  expect(title.textContent).toMatch(/…$/);
  expect(title.textContent).not.toContain("\n");
  // Scrolling a tab must not scroll the question header or the tab navigation.
  expect(title.closest('[data-slot="scroll-area-viewport"]')).toBeNull();
  expect(
    tab("Answer").closest('[data-slot="scroll-area-viewport"]')
  ).toBeNull();
  for (const name of [
    "Answer",
    "Recall details",
    "Provider usage",
    "Caller details"
  ]) {
    await select(name);
    expect(
      panel().querySelector('[data-slot="scroll-area-viewport"]')
    ).not.toBeNull();
  }
  expect(
    panel().querySelector(".recall-caller-question-text")?.textContent
  ).toBe(query);
  await act(async () => copyButton().click());
  expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(query);
  expect(panel().querySelector('[role="status"]')?.textContent).toBe(
    "Question copied."
  );
});

it("reports a failed copy and allows the original question to be copied on retry", async () => {
  const writeClipboard = vi
    .fn(async (_text: string) => {})
    .mockRejectedValueOnce(new Error("Clipboard unavailable"));
  const detail = fixture();
  await render(detail, writeClipboard);
  await select("Caller details");
  await act(async () => copyButton().click());
  expect(panel().querySelector('[role="status"]')?.textContent).toBe(
    "Could not copy this question. Try again."
  );
  await act(async () => copyButton().click());
  expect(writeClipboard).toHaveBeenLastCalledWith(detail.question.query);
  expect(panel().querySelector('[role="status"]')?.textContent).toBe(
    "Question copied."
  );
});

it("keeps missing caller data and missing questions explicit without a copy action", async () => {
  const detail = fixture(null);
  detail.question.metadata = null;
  detail.question.sessionId = null;
  await render(detail);
  expect(document.querySelector(".recall-question-title")?.textContent).toBe(
    "Question unavailable"
  );
  await select("Caller details");
  expect(
    [...panel().querySelectorAll("dd")]
      .slice(0, 2)
      .map((element) => element.textContent)
  ).toEqual(["Unknown", "Not recorded"]);
  expect(
    panel().querySelector(".recall-caller-question-text")?.textContent
  ).toBe("Question unavailable");
  expect(copyButton()).toBeNull();
});

it("does not describe a truncated historical question as complete", async () => {
  const detail = fixture("Only this retained portion is available.");
  detail.question.queryTruncated = true;
  const { writeClipboard } = await render(detail);
  await select("Caller details");
  expect(panel().querySelector("h3")?.textContent).toBe("Recorded question");
  expect(panel().textContent).toContain(
    "Only the recorded portion of this question is available."
  );
  expect(copyButton().getAttribute("aria-label")).toBe(
    "Copy recorded question"
  );
  await act(async () => copyButton().click());
  expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(detail.question.query);
});

it("replaces the full question and copy state when a different record is loaded", async () => {
  await render(fixture("First question"));
  await select("Caller details");
  await act(async () => copyButton().click());
  const next = fixture("Second question\n\nWith another paragraph.");
  next.question.id = "00000000-0000-4000-8000-000000000002";
  const { writeClipboard } = await render(next);
  expect(tab("Answer").getAttribute("aria-selected")).toBe("true");
  await select("Caller details");
  expect(panel().textContent).not.toContain("First question");
  expect(panel().querySelector('[role="status"]')).toBeNull();
  await act(async () => copyButton().click());
  expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(next.question.query);
});

it.each(["Global search", "Design Project"])(
  "shows progress for %s and opens the recorded answer in the same dialog",
  async (scopeLabel) => {
    const acceptedAt = "2026-11-16T09:42:10Z";
    vi.useFakeTimers({
      now: Date.parse(acceptedAt) + 2000,
      toFake: [
        "Date",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval"
      ]
    });
    try {
      const detail = fixture();
      const sessionId =
        scopeLabel === "Design Project"
          ? detail.question.sessionId!
          : undefined;
      const task = {
        id: "00000000-0000-4000-8000-000000000003",
        projectIds: scopeLabel === "Global search" ? null : ["design"],
        outcome: null,
        summary: {
          query: detail.question.query,
          callerName: "codex-mcp-client",
          callerVersion: "0.71.0",
          sessionId,
          acceptedAt,
          status: "queued" as const
        }
      };
      const other = {
        id: "00000000-0000-4000-8000-000000000004",
        projectIds: null,
        outcome: "success" as const,
        questionId: "00000000-0000-4000-8000-000000000005"
      };
      const ownerUserId = "00000000-0000-4000-8000-000000000002";
      const liveRecall = vi
        .fn<NonNullable<PersonalDesktopApi["liveRecall"]>>()
        .mockResolvedValueOnce({ ownerUserId, tasks: [other, task] })
        .mockRejectedValueOnce(
          new Error("The live snapshot is temporarily unavailable.")
        )
        .mockResolvedValueOnce({
          ownerUserId,
          tasks: [{ ...task, summary: { ...task.summary, status: "running" } }]
        })
        .mockResolvedValueOnce({
          ownerUserId,
          tasks: [
            other,
            {
              id: task.id,
              projectIds: task.projectIds,
              outcome: "success",
              questionId: detail.question.id
            }
          ]
        });
      const loadRecallActivity = vi
        .fn(async () => detail)
        .mockRejectedValueOnce(
          Object.assign(new Error("The answer is not readable yet."), {
            code:
              scopeLabel === "Global search" ? "not_found" : "request_failed",
            retryable: scopeLabel !== "Global search"
          })
        );
      const writeClipboard = vi.fn(async () => {});
      await act(async () =>
        root.render(
          <RecallActivityDetail
            api={
              {
                liveRecall,
                loadRecallActivity
              } as unknown as PersonalDesktopApi
            }
            projects={[
              {
                id: "design",
                name: "Design Project",
                threads: [],
                path: null,
                eventCount: 0,
                catalogued: true,
                discoveredAt: null,
                lastSeenAt: null,
                localProjectId: null,
                branch: null,
                remoteDisplay: null,
                isWorktree: false
              }
            ]}
            liveTask={{ id: task.id, scope: "verified-scope" }}
            revision=""
            onClose={vi.fn()}
            adapters={{ openExternal: vi.fn(), writeClipboard }}
          />
        )
      );
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector(".recall-question-title")?.textContent).toBe(
        detail.question.query
      );
      expect(dialog.querySelector(".recall-client-name")?.textContent).toBe(
        "Codex"
      );
      expect(
        dialog.querySelector('[aria-label="Accepted scope"]')?.textContent
      ).toBe(scopeLabel);
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
        "Queued"
      );
      expect(dialog.textContent).toContain("2 s elapsed");
      expect(
        [...dialog.querySelectorAll('[role="tab"]')].map(
          (item) => item.textContent
        )
      ).toEqual(["Caller details"]);
      expect(tab("Caller details").getAttribute("aria-selected")).toBe("true");
      expect(
        panel().querySelector(".recall-caller-question-text")?.textContent
      ).toBe(detail.question.query);
      const callerFields = [...panel().querySelectorAll("dt")].map(
        (item) => item.textContent
      );
      expect(callerFields).toEqual([
        "Calling AI Client",
        "Conversation",
        "Accepted at"
      ]);
      expect(panel().textContent).toContain("codex-mcp-client · 0.71.0");
      expect(panel().textContent).toContain(sessionId ?? "Unavailable");
      await act(async () => copyButton().click());
      expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(
        detail.question.query
      );
      expect(loadRecallActivity).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
        "Queued"
      );
      expect(dialog.querySelector('[role="alert"]')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
        "Running"
      );
      expect(dialog.textContent).toContain("4 s elapsed");
      expect(loadRecallActivity).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(liveRecall.mock.calls).toEqual([
        ["verified-scope", task.id],
        ["verified-scope", task.id],
        ["verified-scope", task.id],
        ["verified-scope", task.id]
      ]);
      expect(loadRecallActivity).toHaveBeenCalledExactlyOnceWith({
        questionId: detail.question.id
      });
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
        "Loading answer…"
      );
      expect(dialog.querySelector('[role="alert"]')).toBeNull();
      expect(tab("Caller details").getAttribute("aria-selected")).toBe("true");
      expect(
        panel().querySelector(".recall-caller-question-text")?.textContent
      ).toBe(detail.question.query);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(liveRecall).toHaveBeenCalledTimes(4);
      expect(loadRecallActivity.mock.calls).toEqual([
        [{ questionId: detail.question.id }],
        [{ questionId: detail.question.id }]
      ]);
      expect(panel().textContent).toContain(detail.answer);
      expect(tab("Answer").getAttribute("aria-selected")).toBe("true");
      expect(document.querySelector('[role="dialog"]')).toBe(dialog);
      expect(dialog.textContent).not.toContain("elapsed");
    } finally {
      vi.useRealTimers();
    }
  }
);

it("retries a stalled live IPC read and ignores its late reply after the answer loads", async () => {
  vi.useFakeTimers();
  try {
    const detail = fixture();
    const taskId = "00000000-0000-4000-8000-000000000003";
    const running = {
      ownerUserId: "00000000-0000-4000-8000-000000000002",
      tasks: [
        {
          id: taskId,
          projectIds: null,
          outcome: null,
          summary: {
            query: detail.question.query,
            callerName: "codex",
            acceptedAt: new Date().toISOString(),
            status: "running" as const
          }
        }
      ]
    };
    let finishStalledRead!: (snapshot: typeof running) => void;
    const liveRecall = vi
      .fn<NonNullable<PersonalDesktopApi["liveRecall"]>>()
      .mockResolvedValueOnce(running)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishStalledRead = resolve;
          })
      )
      .mockResolvedValueOnce({
        ownerUserId: running.ownerUserId,
        tasks: [
          {
            id: taskId,
            projectIds: null,
            outcome: "success",
            questionId: detail.question.id
          }
        ]
      });
    const loadRecallActivity = vi.fn(async () => detail);
    const api = {
      liveRecall,
      loadRecallActivity
    } as unknown as PersonalDesktopApi;
    await act(async () =>
      root.render(
        <RecallActivityDetail
          api={api}
          projects={[]}
          revision=""
          liveTask={{ id: taskId, scope: "scope" }}
          onClose={vi.fn()}
          adapters={{ openExternal: vi.fn(), writeClipboard: vi.fn() }}
        />
      )
    );
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "Running"
    );
    const advance = (ms: number) =>
      act(async () => vi.advanceTimersByTimeAsync(ms));
    await advance(1_000);
    expect(liveRecall).toHaveBeenCalledTimes(2);
    await advance(10_999);
    expect(liveRecall).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(liveRecall.mock.calls).toEqual(
      Array.from({ length: 3 }, () => ["scope", taskId])
    );
    expect(loadRecallActivity).toHaveBeenCalledExactlyOnceWith({
      questionId: detail.question.id
    });
    expect(panel().textContent).toContain(detail.answer);

    await act(async () => finishStalledRead(running));
    await advance(1_000);
    expect(liveRecall).toHaveBeenCalledTimes(3);
    expect(panel().textContent).toContain(detail.answer);
  } finally {
    vi.useRealTimers();
  }
});
