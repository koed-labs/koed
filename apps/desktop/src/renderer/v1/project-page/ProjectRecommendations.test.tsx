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
