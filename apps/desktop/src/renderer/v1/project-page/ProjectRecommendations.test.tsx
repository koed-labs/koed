// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
  RecommendationInput,
  RecommendationResult,
  RecommendationCard
} from "@koed-labs/shared/personal-desktop";
import { ProjectRecommendations } from "./ProjectRecommendations.js";
const scope = { projectId: "project", ownerUserId: "owner" };
const row = {
  title: "Quarterly update",
  key: "session",
  aliases: [],
  latestAt: "2026-12-01T00:00:00Z",
  sessionId: "session",
  client: "codex",
  projectName: "Example",
  route: { kind: "conversation", sessionId: "session" }
} as const;

it("only loads on demand, opens evidence and reverses decisions without changing Memory", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const open = vi.fn();
  let card: RecommendationCard = {
    id: "card",
    version: "initial",
    title: "Reports",
    proposal: "Use bullet points.",
    conversations: 5,
    requests: 8,
    dates: 3,
    wordings: 3,
    latest: row.latestAt,
    decision: "new"
  };
  const load = vi.fn(
    async (
      scopeKey: string,
      request: RecommendationInput
    ): Promise<RecommendationResult> => {
      expect(scopeKey).toBe("owner-scope");
      expect(request.projectId).toBe(scope.projectId);
      if (request.action === "status") return { ...scope, state: "available" };
      if (request.action === "evidence")
        return {
          ...scope,
          id: card.id,
          version: card.version,
          state: "evidence",
          examples: [{ sessionId: "session", at: row.latestAt }]
        };
      if (request.action === "feedback") {
        expect(request.version).toBe(card.version);
        card = {
          ...card,
          version: request.requestId,
          decision: request.decision
        };
      }
      return { ...scope, state: "ready", cards: [card] };
    }
  );
  const click = async (text: string) =>
    act(async () => {
      const button = [...host.querySelectorAll("button")].find((b) =>
        b.textContent?.trim().startsWith(text)
      );
      expect(button, text).toBeDefined();
      button!.click();
    });
  try {
    await act(async () =>
      root.render(
        <ProjectRecommendations
          load={load}
          scopeKey="owner-scope"
          projectId={scope.projectId}
          conversations={[{ ...row, aliases: [] }]}
          open={open}
        />
      )
    );
    expect(load).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain(card.proposal);
    await click("Suggestions");
    expect(host.textContent).toContain(card.proposal);
    expect(host.textContent).not.toContain(row.title);
    await click("Show evidence");
    await click(row.title);
    expect(open).toHaveBeenCalledTimes(1);
    await click("Save for later");
    expect(host.textContent).not.toContain(row.title);
    await click("Unsave");
    await click("Hide");
    expect(host.textContent).not.toContain(card.proposal);
    await click("Hidden suggestions");
    await click("Restore");
    expect(host.textContent).toContain(card.proposal);
    load.mockResolvedValueOnce({ ...scope, state: "pending" });
    await click("Refresh");
    expect(host.textContent).not.toContain(card.proposal);
    expect(host.textContent).toContain("scan");
    load.mockRejectedValueOnce(new Error("private"));
    await click("Refresh");
    expect(host.textContent).not.toContain("private");
    expect(host.textContent).toContain("unavailable");
    expect(load.mock.calls.map(([, r]) => r.action)).toEqual([
      "status",
      "feed",
      "evidence",
      "feedback",
      "feedback",
      "feedback",
      "feedback",
      "feed",
      "feed"
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("ignores an old feed after access is withdrawn and keeps closed sections idle", async () => {
  const host = document.createElement("div"),
    root = createRoot(host);
  let finish: (r: RecommendationResult) => void = () => undefined;
  const pending = new Promise<RecommendationResult>((resolve) => {
    finish = resolve;
  });
  const load = vi
    .fn<
      NonNullable<
        import("@koed-labs/shared/personal-desktop").PersonalDesktopApi["recommendations"]
      >
    >()
    .mockResolvedValueOnce({ ...scope, state: "off" })
    .mockResolvedValueOnce({ ...scope, state: "available" })
    .mockResolvedValueOnce({ ...scope, state: "available" })
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ ...scope, state: "paused" });
  const render = (revision: number) =>
    act(async () =>
      root.render(
        <ProjectRecommendations
          load={load}
          projectId={scope.projectId}
          scopeKey="owner-scope"
          conversations={[]}
          open={vi.fn()}
          revision={revision}
        />
      )
    );
  try {
    await render(1);
    expect(host.childElementCount).toBe(0);
    await render(2);
    await render(3);
    expect(
      load.mock.calls.every(([, input]) => input.action === "status")
    ).toBe(true);
    await act(async () => host.querySelector("button")!.click());
    await render(4);
    expect(host.textContent).toContain("paused");
    await act(async () => finish({ ...scope, state: "ready", cards: [] }));
    expect(host.textContent).toContain("paused");
  } finally {
    await act(async () => root.unmount());
  }
});

it("previews locally and dispatches once only after confirming the current allowance", async () => {
  const host = document.createElement("div"),
    root = createRoot(host);
  const approval = {
    fence: "f".repeat(43),
    expiresAt: new Date(Date.now() + 60000).toISOString()
  };
  let reason: "ready" | "budget" = "ready";
  const load = vi.fn(
    async (
      _: string,
      r: RecommendationInput
    ): Promise<RecommendationResult> => {
      if (r.action === "status") return { ...scope, state: "available" };
      if (r.action === "previewReview")
        return {
          ...scope,
          ...approval,
          state: "preview",
          requests: 4,
          cached: 2,
          groups: ["Separate commits"],
          estimatedInput: 9600,
          tokensLeft: 40000,
          callsLeft: 5,
          reason
        };
      if (r.action === "review")
        return { ...scope, state: "receipt", accepted: true, tokens: 6000 };
      return { ...scope, state: "ready", cards: [] };
    }
  );
  const click = (text: string) =>
    act(async () => {
      const b = [...host.querySelectorAll("button")].find(
        (x) => x.textContent?.trim() === text
      );
      expect(b).toBeDefined();
      b!.click();
    });
  try {
    await act(async () =>
      root.render(
        <ProjectRecommendations
          load={load}
          projectId={scope.projectId}
          scopeKey="scope"
          conversations={[]}
          open={vi.fn()}
        />
      )
    );
    await click("Suggestions");
    await click("Preview AI review");
    expect(host.textContent).toContain("OpenAI");
    expect(host.textContent).toContain("4 redacted examples");
    await click("Cancel");
    expect(load.mock.calls.map((x) => x[1].action)).toEqual([
      "status",
      "feed",
      "previewReview"
    ]);
    await click("Preview AI review");
    await click("Send and review once");
    expect(load.mock.calls.filter((x) => x[1].action === "review")).toEqual([
      ["scope", { action: "review", projectId: scope.projectId, ...approval }]
    ]);
    expect(host.textContent).toContain("Review complete");
    reason = "budget";
    await click("Preview AI review");
    expect(host.textContent).not.toContain("Send and review once");
    expect(host.textContent).toContain("30-day allowance");
  } finally {
    await act(async () => root.unmount());
  }
});
