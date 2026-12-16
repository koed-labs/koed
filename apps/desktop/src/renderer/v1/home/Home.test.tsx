// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopStatusStore } from "../../services/desktop-commands.js";
import {
  DEFAULT_AGENT_LOOK,
  parseAgentLook,
  projectKinLook
} from "../pixelkin/agent-kin.js";
import { KinSpin } from "../onboarding/kin-spin.js";
import * as stage from "../pixelkin/stage.js";
import { fitRestingSpots, placeRear, rollKey } from "./home-floor-layout.js";
import {
  stageProject,
  stageThread
} from "../project-page/project-stage.fixture.js";
import { homeInventory } from "./project-collections.js";
import { Home, HOME_RERANK_MS } from "./Home.js";
import {
  homeClients,
  selectHomeView,
  type HomeProjectEntry,
  type HomeView
} from "./home-model.js";
import { homeStatus } from "./home-status.fixture.js";

const agent = { name: "Koed", look: DEFAULT_AGENT_LOOK };
const projectsView: HomeView = { kind: "projects", warnings: [] };
const entry = (
  id: string,
  latestAt: string,
  eventCount = 10
): HomeProjectEntry => ({ id, name: id, eventCount, latestAt });

it("keeps rolls close to the coins in a shallower strip when the floor is resized", () => {
  const rolls = Array.from({ length: 6 }, (_, i) => ({
    id: String(i),
    kind: "roll" as const
  }));
  const floor = {
    rolls,
    conversations: [{ key: "new" }],
    rear: new Set(rolls.map(({ id }) => rollKey(id))),
    released: undefined
  };
  // A narrow stage needs a second row. On widening, bring those rolls back in.
  const narrow = placeRear(floor, 240, new Map());
  expect([...narrow.values()].some(({ lane }) => lane > 33)).toBe(true);
  const wide = placeRear(floor, 900, narrow);
  for (const { lane } of wide.values()) {
    expect(lane).toBeGreaterThanOrEqual(18);
    expect(lane).toBeLessThanOrEqual(33);
  }
});

it("stops exhaustive resize searches after the first miss in each pass", () => {
  // At zero half-width, these two anchors cover the entire floor band.
  const resting = new Map([
    ["anchor-a", { x: 0, lane: 6.5 }],
    ["anchor-b", { x: 0, lane: 19.5 }],
    ["displaced-a", { x: 1, lane: 6.5 }],
    ["displaced-b", { x: 2, lane: 19.5 }]
  ]);
  const onScanLane = vi.fn<(lane: number) => void>();

  const { spots } = fitRestingSpots(resting, 0, onScanLane);

  // Only a full scan starts at lane zero.
  const fullScans = () => onScanLane.mock.calls.filter(([lane]) => lane === 0);
  expect(fullScans()).toHaveLength(1);
  expect(spots.get("displaced-a")?.lane).toBeCloseTo(8.4448, 4);
  expect(spots.get("displaced-b")?.lane).toBeCloseTo(15.1918, 4);

  fitRestingSpots(resting, 0, onScanLane);
  expect(fullScans()).toHaveLength(2);
});

it.each([
  { half: 0, fullSorts: 1 },
  { half: 20, fullSorts: 0 }
])(
  "sorts $fullSorts times when fitting to half-width $half",
  ({ half, fullSorts }) => {
    const resting = new Map([
      ["anchor-a", { x: 0, lane: 6.5 }],
      ["anchor-b", { x: 0, lane: 19.5 }],
      ["displaced-a", { x: 21, lane: 6.5 }],
      ["displaced-b", { x: 22, lane: 19.5 }]
    ]);
    const sort = vi.spyOn(Array.prototype, "sort");
    let calls: number;
    try {
      fitRestingSpots(resting, half);
      calls = sort.mock.calls.length;
    } finally {
      sort.mockRestore();
    }
    expect(calls).toBe(fullSorts);
  }
);

it("does not reuse a gap filled by an earlier fallback", () => {
  const resting = new Map([
    ["anchor-a", { x: 0, lane: 7 }],
    ["anchor-b", { x: 0, lane: 20 }],
    ["displaced-a", { x: 1, lane: 7 }],
    ["displaced-b", { x: 2, lane: 20 }]
  ]);

  const { spots } = fitRestingSpots(resting, 0);

  expect(spots.get("displaced-a")?.lane).toBe(0);
  expect(spots.get("displaced-b")?.lane).toBeCloseTo(15.1918, 4);
});

it("preserves a narrow gap found on a newly introduced lane after a miss", () => {
  const resting = new Map([
    ["anchor-a", { x: 0, lane: 5 }],
    ["anchor-b", { x: 0, lane: 8.44480075 }],
    ["anchor-c", { x: 0, lane: 22.44480125 }],
    ["displaced-a", { x: 1, lane: 5 }],
    ["displaced-b", { x: 2, lane: 5 }]
  ]);

  const { spots } = fitRestingSpots(resting, 0);

  expect(spots.get("displaced-a")?.lane).toBeCloseTo(8.4448, 7);
  expect(spots.get("displaced-b")?.lane).toBeCloseTo(15.444801, 7);
});

describe("Home", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reducedMotion = false;
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-11-03T12:00:00Z") });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    reducedMotion = false;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduce") && reducedMotion,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const render = async (
    props: Partial<Parameters<typeof Home>[0]> & { entries: HomeProjectEntry[] }
  ) =>
    act(async () =>
      root.render(
        <Home
          view={projectsView}
          clients={[]}
          agent={agent}
          statusStore={new DesktopStatusStore()}
          onOpenProject={() => undefined}
          {...props}
        />
      )
    );
  const kin = (name: string) =>
    container.querySelector<HTMLButtonElement>(
      `button[aria-label^="Select Project ${name},"]`
    )!;
  const previewAction = () =>
    container.querySelector<HTMLButtonElement>(".v1-home-overview button")!;
  const secondClick = (button: HTMLElement) =>
    button.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
  const front = (name: string) => kin(name).hasAttribute("data-lead");

  it("polls less often while idle and honors the server's retry interval", async () => {
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const idle = { ownerUserId: "owner", tasks: [] };
    const read = vi
      .fn<NonNullable<Parameters<typeof Home>[0]["recall"]>["read"]>()
      .mockResolvedValue(idle)
      .mockResolvedValueOnce(idle)
      .mockResolvedValueOnce({ retryAfterMs: 20_000 });
    await render({
      entries: [entry("One", "")],
      recall: { scope: "test", read }
    });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(2999));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    hidden = true;
    await act(async () =>
      document.dispatchEvent(new Event("visibilitychange"))
    );
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    hidden = false;
    await act(async () =>
      document.dispatchEvent(new Event("visibilitychange"))
    );
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(9999));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("opens the exact task for an animated Project or Chief of Staff", async () => {
    const active = {
      id: "672daf6d-6141-47f3-98fc-a3ae9db87502",
      projectIds: ["One"],
      outcome: null
    };
    const global = {
      id: "672daf6d-6141-47f3-98fc-a3ae9db87503",
      projectIds: null,
      outcome: null
    };
    const read = vi.fn(async () => ({
      ownerUserId: "672daf6d-6141-47f3-98fc-a3ae9db87501",
      tasks: [active, global]
    }));
    const onOpenProject = vi.fn();
    const onOpenRecall = vi.fn();
    await render({
      entries: [entry("One", ""), entry("Two", "")],
      recall: { scope: "test", read },
      onOpenProject,
      onOpenRecall
    });
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open recall for One"]'
      )!
      .click();
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open global recall for Chief of Staff"]'
      )!
      .click();
    await act(async () => kin("Two").click());
    expect(onOpenProject).not.toHaveBeenCalled();
    await act(async () => previewAction().click());
    expect(onOpenRecall.mock.calls).toEqual([[active.id], [global.id]]);
    expect(onOpenProject.mock.calls).toEqual([["Two"]]);
    read.mockResolvedValue({
      ownerUserId: "672daf6d-6141-47f3-98fc-a3ae9db87501",
      tasks: []
    });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => kin("One").click());
    await act(async () => previewAction().click());
    expect(onOpenProject).toHaveBeenLastCalledWith("One");
  });

  it("loops only the recalled Project, resolves once, then restores its normal Kin", async () => {
    vi.spyOn(stage, "pixelkinEngineAvailable").mockReturnValue(true);
    const actors = vi
      .spyOn(stage, "addPixelkin")
      .mockImplementation(() => () => {});
    const task = {
      id: "672daf6d-6141-47f3-98fc-a3ae9db87502",
      projectIds: ["One"]
    };
    let outcome: "success" | null = null;
    const read = vi.fn(async () => ({
      ownerUserId: "owner",
      tasks: [{ ...task, outcome }]
    }));
    await render({
      entries: [entry("One", "2026-11-02"), entry("Two", "2026-11-01")],
      recall: { scope: "verified", read }
    });
    const actor = (name: string) =>
      actors.mock.calls.find(([a]) => kin(name).contains(a.canvas))![0];
    expect(read).toHaveBeenCalledWith("verified");
    const loop = actor("One").reaction;
    expect(loop).toMatchObject({ kind: "reading", outcome: null });
    expect(actor("Two").reaction).toBeUndefined();
    await render({
      entries: [entry("One", "2026-11-02", 14), entry("Two", "2026-11-01")],
      recall: { scope: "verified", read }
    });
    expect(kin("One").querySelector(".v1-home-feed b")?.textContent).toBe("+4");
    expect(actor("One").canvas.dataset.recalling).toBe("true");
    expect(actor("One").hopAt).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(actor("One").reaction).toBe(loop);
    outcome = "success";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(actor("One").reaction).toMatchObject({
      kind: "reading",
      outcome
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(actor("One").reaction).toBeUndefined();
    expect(actor("One").canvas.dataset.recalling).toBeUndefined();
  });

  it.each([0, 2, 7])(
    "brings the Chief into a stage with %i Projects and restores it after the ending",
    async (count) => {
      vi.spyOn(stage, "pixelkinEngineAvailable").mockReturnValue(true);
      const actors = vi
        .spyOn(stage, "addPixelkin")
        .mockImplementation(() => () => {});
      let outcome: "failure" | null = null;
      const read = async () => ({
        ownerUserId: "owner",
        tasks: [
          {
            id: "672daf6d-6141-47f3-98fc-a3ae9db87502",
            projectIds: null,
            outcome
          }
        ]
      });
      const entries = Array.from({ length: count }, (_, i) =>
        entry(String(i), "2026-11-02")
      );
      await render({
        entries,
        showStageHost: false,
        view: count ? projectsView : { kind: "empty", warnings: [] },
        recall: { scope: "verified", read }
      });
      const visitor = actors.mock.calls.find(
        ([actor]) => actor.transition
      )?.[0];
      expect(visitor?.transition?.direction).toBe("enter");
      expect(!!visitor?.transition?.other).toBe(count === 7);
      expect(container.querySelectorAll(".v1-home-kin[hidden]").length).toBe(
        count === 7 ? 1 : 0
      );
      expect(container.querySelectorAll("[data-coin-project]").length).toBe(
        Math.min(count, 6)
      );
      const advance = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await advance(900);
      expect(visitor?.reaction).toMatchObject({
        kind: "reading",
        outcome: null
      });
      outcome = "failure";
      await advance(100);
      expect(visitor?.reaction?.outcome).toBe("failure");
      await advance(2799);
      expect(visitor?.transition).toBeUndefined();
      await advance(1);
      expect(visitor?.transition?.direction).toBe("leave");
      await advance(700);
      expect(container.contains(visitor!.canvas)).toBe(false);
      expect(container.querySelectorAll("[data-coin-project]").length).toBe(
        count
      );
      expect(container.querySelectorAll(".v1-home-kin[hidden]").length).toBe(0);
      await advance(3000);
      expect(container.querySelector(".v1-home-chief")).toBeNull();
    }
  );

  it("restores a borrowed spot when the feed stalls and ignores the late running snapshot", async () => {
    const entries = Array.from({ length: 7 }, (_, i) =>
      entry(String(i), "2026-11-02")
    );
    const running = {
      ownerUserId: "owner",
      tasks: [
        {
          id: "672daf6d-6141-47f3-98fc-a3ae9db87502",
          projectIds: null,
          outcome: null
        }
      ]
    };
    const read = vi.fn(async () => running);
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await render({ entries, recall: { scope: "verified", read } });
    // A long task stays visible while the feed keeps confirming it.
    await advance(180_000);
    expect(container.querySelector(".v1-home-kin[hidden]")).not.toBeNull();
    let release!: (value: typeof running) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    read.mockResolvedValue({ ownerUserId: "owner", tasks: [] });
    await advance(11_000);
    expect(container.querySelector(".v1-home-chief")).toBeNull();
    expect(container.querySelector(".v1-home-kin[hidden]")).toBeNull();
    const attempts = read.mock.calls.length;
    await advance(2_000);
    expect(read).toHaveBeenCalledTimes(attempts + 1);
    await act(async () => release(running));
    expect(container.querySelector(".v1-home-chief")).toBeNull();
    read.mockResolvedValue(running);
    await advance(3_000);
    expect(container.querySelector(".v1-home-chief")).not.toBeNull();
  });

  it("borrows the spot whose ending finished while the other Projects are still searching", async () => {
    reducedMotion = true;
    const entries = Array.from({ length: 7 }, (_, i) =>
      entry(String(i), "2026-11-02")
    );
    let global = false;
    let outcome: "success" | null = null;
    const read = async () => ({
      ownerUserId: "owner",
      tasks: [
        ...(global
          ? [
              {
                id: "00000000-6141-47f3-98fc-a3ae9db87501",
                projectIds: null,
                outcome: null
              }
            ]
          : []),
        {
          id: "00000000-6141-47f3-98fc-a3ae9db87502",
          projectIds: entries.slice(0, 6).map((e) => e.id),
          outcome: null
        },
        {
          id: "00000000-6141-47f3-98fc-a3ae9db87503",
          projectIds: ["6"],
          outcome
        }
      ]
    });
    await render({ entries, recall: { scope: "verified", read } });
    outcome = "success";
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    global = true;
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(kin("6").hidden).toBe(true);
    expect(kin("6").disabled).toBe(true);
    expect(container.querySelector(".v1-home-chief")).not.toBeNull();
  });

  it("does not replay a Project's retained result after it leaves and rejoins the stage", async () => {
    const entries = [entry("One", ""), entry("Two", "")];
    const onOpenRecall = vi.fn();
    let outcome: "success" | null = null;
    const read = async () => ({
      ownerUserId: "owner",
      tasks: [
        {
          id: "00000000-6141-47f3-98fc-a3ae9db87502",
          projectIds: ["One"],
          outcome
        }
      ]
    });
    const props = { onOpenRecall, recall: { scope: "verified", read } };
    const activeButton = () =>
      container.querySelector('button[aria-label="Open recall for One"]');
    await render({ ...props, entries });
    outcome = "success";
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(activeButton()).toBeTruthy();

    await render({ ...props, entries: [entries[1]!] });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    await render({ ...props, entries });
    expect(kin("One")).toBeTruthy();
    expect(activeButton()).toBeNull();
  });

  it("uses the newly vacant spot if the borrowed Project disappears during a global search", async () => {
    const entries = Array.from({ length: 7 }, (_, i) =>
      entry(String(i), "2026-11-02")
    );
    const recall = {
      scope: "verified",
      read: async () => ({
        ownerUserId: "owner",
        tasks: [
          {
            id: "00000000-6141-47f3-98fc-a3ae9db87501",
            projectIds: null,
            outcome: null
          }
        ]
      })
    };
    await render({ entries, recall });
    const removed = entries.find((entry) => kin(entry.name).hidden)!;
    await render({
      entries: entries.filter((entry) => entry !== removed),
      recall
    });
    expect(container.querySelector(".v1-home-chief")).not.toBeNull();
    expect(container.querySelectorAll("[data-coin-project]").length).toBe(6);
    expect(container.querySelector(".v1-home-kin[hidden]")).toBeNull();
  });

  it("pauses hidden Home reads and discards pending responses on scope change", async () => {
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const read = vi.fn(async () => ({ ownerUserId: "owner", tasks: [] }));
    const entries = [entry("One", "2026-11-02")];
    let finish!: (value: Awaited<ReturnType<typeof read>>) => void;
    const pending = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof read>>>((resolve) => {
          finish = resolve;
        })
    );
    await render({ entries, recall: { scope: "old", read: pending } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(pending).toHaveBeenCalledTimes(1);
    await render({ entries, recall: { scope: "current", read } });
    expect(read).toHaveBeenCalledWith("current");
    await act(async () => {
      finish({ ownerUserId: "old", tasks: [] });
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(pending).toHaveBeenCalledTimes(1);
    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each<HomeView>([
    { kind: "attention", problems: [], primary: null },
    { kind: "empty", warnings: [] }
  ])("puts the $kind state on the same stage as Projects", async (view) => {
    await render({ view, entries: [] });
    // No clients, no keycap row: the stage closes up rather than keep a gap.
    expect(container.querySelector(".v1-home-keycaps")).toBeNull();
    expect(
      container.querySelector(".v1-home-stage .v1-home-caption")
    ).not.toBeNull();
    // While loading nothing is known about the clients yet.
    if (view.kind === "attention") return;
    await render({
      view,
      entries: [],
      clients: [
        {
          id: "codex",
          name: "Codex",
          state: "connected",
          label: "Connected",
          version: null
        }
      ]
    });
    expect(
      container.querySelector(
        ".v1-home-stage .v1-home-stage-top .v1-home-keycaps"
      )
    ).not.toBeNull();
  });

  it("loads with the large shadcn spinner and no Kin or recovery buttons", async () => {
    await render({ entries: [], view: { kind: "loading" } });
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(
      container.querySelector('.v1-home-spinner[role="status"]')
    ).not.toBeNull();
    expect(container.textContent).toContain("Making room for your Projects");
    expect(container.querySelector(".v1-pixelkin")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });

  it("shows a sad Kin and a neutral shadcn button that starts Koed", async () => {
    const statusStore = new DesktopStatusStore();
    const run = vi.spyOn(statusStore, "run").mockResolvedValue(undefined);
    const problem: import("./home-model.js").HomeProblem = {
      id: "services",
      title: "Koed services",
      message: "Koed isn’t running.",
      action: { command: "start", label: "Start Koed", requiresConsent: false }
    };
    await render({
      entries: [],
      statusStore,
      view: { kind: "attention", problems: [problem], primary: problem }
    });
    expect(container.querySelector('[data-expression="sad"]')).not.toBeNull();
    const button = container.querySelector<HTMLButtonElement>(
      '[data-slot="button"]'
    )!;
    expect(button.textContent).toBe("Start Koed");
    expect(button.className).toContain("bg-popover");
    expect(button.className).not.toContain("bg-primary");
    await act(async () => button.click());
    expect(run).toHaveBeenCalledWith("start", undefined);
  });

  it("lays conversations in no Project on the floor as coins", async () => {
    const onOpenConversation = vi.fn();
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      looseConversations: [
        {
          key: "older",
          title: "Older loose chat",
          latestAt: "2026-11-01T00:00:00Z",
          client: null
        },
        {
          key: "newer",
          title: "Pi OAuth and Extension Repair",
          latestAt: "2026-11-03T00:00:00Z",
          client: "pi"
        }
      ],
      onOpenConversation
    });
    const coins = [
      ...container.querySelectorAll<HTMLButtonElement>(".v1-home-floor-coin")
    ];
    // Newest first; the tooltip names it, with its client's logo and how
    // long ago it was active.
    expect(coins.map((coin) => coin.getAttribute("aria-label"))).toEqual([
      "Select Pi OAuth and Extension Repair",
      "Select Older loose chat"
    ]);
    expect(coins[0]!.querySelector(".v1-home-floor-title")?.textContent).toBe(
      "Pi OAuth and Extension Repair"
    );
    expect(coins[0]!.querySelector(".v1-home-floor-ago")?.textContent).toBe(
      "12h ago"
    );
    expect(coins[1]!.querySelector(".v1-home-floor-ago")?.textContent).toBe(
      "3d ago"
    );
    expect(coins[0]!.querySelector(".v1-home-floor-client")).not.toBeNull();
    expect(coins[1]!.querySelector(".v1-home-floor-client")).toBeNull();
    await act(async () => coins[0]!.click());
    expect(coins[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(onOpenConversation).not.toHaveBeenCalled();
    const preview = () =>
      container.querySelector<HTMLButtonElement>(
        ".v1-home-stage > .v1-home-inspector h3 button"
      );
    expect(preview()?.textContent).toBe("Pi OAuth and Extension Repair");
    await act(async () => coins[1]!.click());
    expect(preview()?.textContent).toBe("Older loose chat");
    expect(coins[0]!.hasAttribute("data-selected")).toBe(false);
    await act(async () => {
      coins[1]!.focus();
      coins[1]!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true
        })
      );
      expect(document.activeElement).toBe(preview());
      preview()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(document.activeElement).toBe(coins[1]);
    expect(preview()).toBeNull();
    await act(async () => coins[0]!.click());
    await act(async () => preview()!.click());
    expect(onOpenConversation.mock.calls).toEqual([["newer"]]);
  });

  it("opens a Home chest directly into rolls and restores focus on repacking", async () => {
    reducedMotion = true;
    const onOpenConversation = vi.fn();
    const looseConversations = Array.from({ length: 304 }, (_, i) => ({
      key: String(i),
      title: `Loose ${i}`,
      latestAt: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
      client: null
    }));
    await render({
      entries: [],
      view: { kind: "empty", warnings: [] },
      onOpenConversation,
      looseConversations
    });
    const groups = () => [
      ...container.querySelectorAll<HTMLButtonElement>("[data-coin-group]")
    ];
    const coins = () => [
      ...container.querySelectorAll<HTMLButtonElement>(
        "[data-coin-conversation]"
      )
    ];
    const action = (name: string) =>
      [
        ...container.querySelectorAll<HTMLButtonElement>(
          ".v1-home-stage > .v1-home-inspector button"
        )
      ].find((b) => b.textContent?.trim() === name)!;
    expect(coins()).toHaveLength(24);
    expect(groups()).toHaveLength(5);
    expect(groups()[4]?.getAttribute("aria-label")).toBe(
      "Treasure chest of 200 Conversations"
    );
    await act(async () => groups()[4]!.click());
    expect(
      container.querySelector(".v1-project-roll-info")?.textContent
    ).toContain("Last active");
    await act(async () => action("Open chest").click());
    expect(groups().map((g) => g.getAttribute("aria-label"))).toEqual(
      Array(14).fill("Roll of 20 Conversations")
    );
    expect(document.activeElement).toBe(groups()[4]);
    await act(async () => groups()[6]!.click());
    await act(async () => action("Unroll coins").click());
    expect(groups()).toHaveLength(13);
    expect(coins()).toHaveLength(44);
    expect(document.activeElement).toBe(coins()[24]);
    expect(action("Roll up")).toBeUndefined();
    await act(async () => groups()[4]!.click());
    expect(action("Unroll coins")).toBeTruthy();
    expect(action("Roll up")).toBeUndefined();
    await act(async () => coins()[0]!.click());
    expect(action("Roll up")).toBeUndefined();
    await act(async () => coins()[24]!.click());
    expect(action("Loose 159")).toBeTruthy();
    await act(async () => action("Roll up").click());
    expect(document.activeElement).toBe(groups()[6]);
    expect(coins()).toHaveLength(24);
    await act(async () => action("Close chest").click());
    expect(document.activeElement).toBe(groups()[4]);
    expect(groups()).toHaveLength(5);
    expect(container.querySelector(".v1-home-today")?.textContent).toContain(
      "0 recent conversations loose"
    );
    expect(onOpenConversation).not.toHaveBeenCalled();
  });

  it("restores Today on deselection, background click and assignment", async () => {
    const row = {
      key: "a",
      title: "First",
      latestAt: "2026-11-02",
      client: null
    };
    const props = {
      entries: [entry("koed", "2026-11-01")],
      onOpenConversation: vi.fn(),
      looseConversations: [row]
    };
    await render(props);
    const click = (selector: string) =>
      act(async () => container.querySelector<HTMLElement>(selector)!.click());
    const coin = "[data-coin-conversation]";
    const today = () => container.querySelector(".v1-home-today");
    await click(coin);
    expect(today()).toBeNull();
    await click(coin);
    expect(today()).not.toBeNull();
    await click(coin);
    await click(".v1-home-stage");
    expect(today()).not.toBeNull();
    await click(coin);
    await render({ ...props, looseConversations: [] });
    expect(today()).not.toBeNull();
    await render(props);
    expect(today()).not.toBeNull();
  });

  it("keeps Home mounted with SVG coins when the first WebGL draw throws", async () => {
    const draw = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("WebGL context lost");
      })
      .mockReturnValue(null);
    vi.spyOn(stage, "pixelkinEngineAvailable").mockReturnValue(true);
    vi.spyOn(stage, "sharedKinRenderer").mockReturnValue({
      render: draw,
      canvas: document.createElement("canvas"),
      available: true,
      ready: Promise.resolve(),
      gl: null
    });
    const onOpenConversation = vi.fn();
    await render({
      entries: [],
      looseConversations: [
        {
          key: "loose",
          title: "Loose chat",
          latestAt: "2026-11-03T00:00:00Z",
          client: null
        }
      ],
      onOpenConversation
    });

    expect(draw).toHaveBeenCalled();
    const coin = container.querySelector<HTMLButtonElement>(
      ".v1-home-floor-coin"
    )!;
    expect(coin.querySelectorAll(".v1-coin-vector > svg")).toHaveLength(2);
    await act(async () => coin.click());
    expect(coin.hasAttribute("data-selected")).toBe(true);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(".v1-home-inspector h3 button")!
        .click()
    );
    expect(onOpenConversation).toHaveBeenCalledWith("loose");
  });

  it("does not cache coin artwork when a completed draw loses WebGL", async () => {
    const canvas = document.createElement("canvas");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      clearRect: vi.fn()
    } as unknown as CanvasRenderingContext2D);
    const draw = vi.fn().mockReturnValue(canvas);
    const gl = { isContextLost: () => true } as WebGL2RenderingContext;
    vi.spyOn(stage, "pixelkinEngineAvailable").mockReturnValue(true);
    vi.spyOn(stage, "sharedKinRenderer").mockReturnValue({
      render: draw,
      canvas,
      available: true,
      ready: Promise.resolve(),
      gl
    });
    const conversation = {
      title: "Loose chat",
      latestAt: "2026-11-02T00:00:00Z",
      client: null
    };
    await render({
      entries: [],
      looseConversations: [
        { ...conversation, key: "first" },
        { ...conversation, key: "second" }
      ],
      onOpenConversation: vi.fn()
    });

    expect(draw).toHaveBeenCalledTimes(4);
    expect(
      container.querySelectorAll(".v1-home-floor-coin .v1-coin-vector > svg")
    ).toHaveLength(4);
  });

  const pointer = (
    target: Element,
    type: string,
    clientX: number,
    clientY = 0,
    pointerId = 1
  ) => {
    const event = new PointerEvent(type, {
      bubbles: true,
      button: 0,
      isPrimary: true,
      pointerId,
      clientX,
      clientY
    });
    // Pointer samples carry hardware timestamps; follow the fake clock.
    Object.defineProperty(event, "timeStamp", { value: performance.now() });
    return target.dispatchEvent(event);
  };

  // A coin's offset from the stage centre, from `calc(50% + Npx)`.
  const offsetOf = (coin: HTMLElement) =>
    parseFloat(
      /([-\d.]+)px/.exec(coin.style.getPropertyValue("--coin-x"))?.[1] ?? "0"
    );

  describe("Project coins", () => {
    const latestAt = "2026-11-03T11:59:00Z";
    const conversation = (key: string, projectIds = ["project"]) => ({
      key,
      sessionId: key,
      projectIds,
      title: "Conversation " + key,
      latestAt,
      aliases: [key],
      client: "codex" as const
    });
    const foreground = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(".v1-home-project-coin")
      );
    const first = () => foreground()[0]!;
    it("joins a pending execution and its capture in either order without losing Project navigation", async () => {
      const draft = {
        ...conversation("execution:a"),
        projectName: "Project",
        route: { kind: "conversation" as const, executionId: "a" }
      };
      const capture = {
        ...draft,
        key: "session:b",
        title: "Captured",
        sessionId: "b",
        aliases: ["session:b", draft.key]
      };
      const groups = [
        {
          id: "project",
          name: "Project",
          managed: true,
          latestAt,
          conversations: [draft]
        },
        { id: "no-project", name: "Loose", latestAt, conversations: [capture] }
      ];
      for (const order of [groups, [...groups].reverse()]) {
        const inventory = homeInventory(order);
        expect(inventory.conversations).toHaveLength(1);
        expect(inventory.loose).toHaveLength(0);
        expect(inventory.rowFor(capture.key, "project")).toBe(draft);
        await render({
          entries: [entry("project", latestAt)],
          clients: [codexClient],
          conversations: inventory.conversations,
          onOpenConversation: vi.fn()
        });
        expect(first().dataset.coinConversation).toBe(capture.key);
        expect(
          container.querySelector(".v1-home-today")?.textContent
        ).toContain("1 Conversation");
        const client =
          container.querySelector<HTMLButtonElement>(".v1-home-keycap")!;
        await act(async () => client.click());
        expect(
          container.querySelector(".v1-home-overview")?.textContent
        ).toContain("1 Conversation · 0 unassigned");
        await act(async () => client.click());
      }
    });
    it("keeps the foreground and background in place while previewing the Project", async () => {
      const rows = Array.from({ length: 67 }, (_, i) => ({
        ...conversation(String(i)),
        latestAt: new Date(Date.now() - i * 86400000).toISOString()
      }));
      const inventory = [
        stageProject(
          rows.map((c, i) =>
            stageThread(
              c.key,
              i === 0
                ? [{ kind: "session", inclusionId: "direct" }]
                : i === 1
                  ? [
                      { kind: "folder", inclusionId: "local" },
                      { kind: "repository", inclusionId: "git" }
                    ]
                  : [{ kind: "repository", inclusionId: "git" }],
              { latestAt: c.latestAt }
            )
          )
        )
      ];
      await render({
        entries: [entry("project", latestAt)],
        inventory,
        conversations: rows,
        onOpenConversation: vi.fn()
      });
      expect(foreground()).toHaveLength(7);
      expect(first().dataset.coinConversation).toBe("0");
      const pile = container.querySelector(".v1-home-back-pile")!;
      expect(pile.getAttribute("aria-hidden")).toBe("true");
      expect(pile.querySelector("button")).toBeNull();
      expect(pile.querySelector("[data-packed]")).not.toBeNull();
      const before = kin("project").style.cssText;
      await act(async () => kin("project").click());
      expect(previewAction().textContent).toContain("Open Project");
      expect(kin("project").style.cssText).toBe(before);
      expect(foreground()).toHaveLength(7);
      expect(container.querySelector(".v1-home-back-pile")).toBe(pile);
      await act(async () => kin("project").click());
      expect(container.querySelector(".v1-home-today")).not.toBeNull();
    });
    it("selects all visible copies, counts once and opens from the clicked Project", async () => {
      const onOpenConversation = vi.fn();
      await render({
        entries: [entry("a", latestAt), entry("b", latestAt)],
        conversations: [conversation("shared", ["a", "b"])],
        onOpenConversation
      });
      expect(container.querySelector(".v1-home-today")?.textContent).toContain(
        "1 Conversation"
      );
      const other = foreground()[1]!;
      await act(async () => other.click());
      expect(foreground().every((c) => c.hasAttribute("data-selected"))).toBe(
        true
      );
      expect(
        container.querySelectorAll(".v1-home-kin[data-linked]")
      ).toHaveLength(2);
      expect(container.querySelector(".v1-home-memberships")?.textContent).toBe(
        "a · b"
      );
      await act(async () => secondClick(other));
      expect(onOpenConversation).toHaveBeenCalledWith("shared", "b");
    });
    it("keeps an in-area landing, returns a wide throw and never transfers membership", async () => {
      const drop = vi.fn(),
        open = vi.fn();
      const props = {
        entries: [entry("project", latestAt)],
        conversations: [conversation("one")],
        onOpenConversation: open,
        onDropConversation: drop
      };
      await render(props);
      const pos = () => ({
        x: parseFloat(first().style.left),
        y: parseFloat(first().style.top)
      });
      const start = pos();
      const toss = async (x: number, y: number) => {
        await act(async () => {
          pointer(first(), "pointerdown", pos().x, pos().y);
          pointer(first(), "pointermove", x, y);
        });
        expect(first().dataset.motion).toBe("held");
        await act(async () => {
          pointer(first(), "pointerup", x, y);
          first().dispatchEvent(
            new MouseEvent("click", { bubbles: true, detail: 1 })
          );
        });
        await act(async () => vi.advanceTimersByTime(32));
        if (x === 850) expect(first().dataset.motion).toBe("flying");
        await act(async () => vi.advanceTimersByTime(3500));
        expect(first().dataset.motion).toBeUndefined();
      };
      await toss(start.x + 18, start.y);
      expect(pos().x).toBe(Math.round(start.x + 18));
      const moved = pos();
      await render({
        ...props,
        conversations: [conversation("one"), conversation("two")]
      });
      expect(pos()).toEqual(moved);
      await toss(850, start.y + 120);
      expect(Math.abs(pos().x - 440)).toBeLessThanOrEqual(76);
      expect(Math.abs(pos().y - start.y)).toBeLessThan(28);
      expect(open).not.toHaveBeenCalled();
      expect(drop).not.toHaveBeenCalled();
      expect(container.querySelector(".v1-home-today")).not.toBeNull();
    });
    it("lands one new capture at a shared foreground coin and leaves older imports still", async () => {
      const animations: {
        onfinish: (() => void) | null;
        cancel: () => void;
      }[] = [];
      Object.assign(HTMLElement.prototype, {
        animate: () => {
          const animation = { onfinish: null, cancel: () => undefined };
          animations.push(animation);
          return animation;
        }
      });
      try {
        const props = {
          entries: [entry("project", latestAt), entry("other", latestAt)],
          clients: [codexClient],
          onOpenConversation: vi.fn()
        };
        const imported = {
          ...conversation("old"),
          latestAt: "2026-07-01T12:00:00Z"
        };
        await render({ ...props, conversations: [] });
        await render({ ...props, conversations: [imported] });
        expect(container.querySelector(".v1-home-coin")).toBeNull();
        await render({
          ...props,
          conversations: [imported, conversation("live", ["project", "other"])]
        });
        expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(1);
        expect(container.querySelectorAll("[data-arriving]")).toHaveLength(1);
        await act(async () => animations[0]!.onfinish?.());
        expect(container.querySelector("[data-arriving]")).toBeNull();
        expect(
          foreground().filter((c) => c.dataset.coinConversation === "live")
        ).toHaveLength(2);
      } finally {
        delete (HTMLElement.prototype as { animate?: unknown }).animate;
      }
    });

    it("settles immediately in its own area with reduced motion", async () => {
      reducedMotion = true;
      const props = {
        entries: [entry("project", latestAt)],
        clients: [codexClient],
        onOpenConversation: vi.fn()
      };
      await render({ ...props, conversations: [] });
      await render({ ...props, conversations: [conversation("live")] });
      expect(container.querySelector(".v1-home-coin")).toBeNull();
      await act(async () => {
        pointer(first(), "pointerdown", 440, 300);
        pointer(first(), "pointermove", 20, 500);
        pointer(first(), "pointerup", 20, 500);
      });
      expect(first().dataset.motion).toBeUndefined();
      expect(Math.abs(parseFloat(first().style.left) - 440)).toBeLessThan(76);
    });

    it("returns to Today when dismissing a coin or removing the selected Project", async () => {
      const props = {
        entries: [entry("project", latestAt)],
        conversations: [conversation("a")],
        onOpenConversation: vi.fn()
      };
      await render(props);
      await act(async () => kin("project").click());
      await act(async () => first().click());
      expect(
        container.querySelector(".v1-project-coin-preview")
      ).not.toBeNull();
      await act(async () => {
        first().dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        );
      });
      expect(container.querySelector(".v1-home-today")).not.toBeNull();
      await act(async () => kin("project").click());
      await render({
        ...props,
        entries: [entry("other", latestAt)],
        conversations: []
      });
      expect(container.querySelector(".v1-home-today")).not.toBeNull();
    });
  });

  it("throws a floor coin without opening its conversation", async () => {
    reducedMotion = true;
    const onOpenConversation = vi.fn();
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      looseConversations: [
        {
          key: "loose",
          title: "Loose chat",
          latestAt: "2026-11-03T00:00:00Z",
          client: null
        }
      ],
      onOpenConversation
    });
    const coin = container.querySelector(".v1-home-floor-coin")!;
    await act(async () => {
      pointer(coin, "pointerdown", 0);
      pointer(coin, "pointermove", 60);
      pointer(coin, "pointermove", 120);
    });
    expect(coin.getAttribute("data-motion")).toBe("held");
    await act(async () => {
      pointer(coin, "pointerup", 120);
      (coin as HTMLElement).click();
    });
    // With reduced motion it drops straight to the floor where it was let go.
    expect(coin.getAttribute("data-motion")).toBe("rest");
    expect((coin as HTMLElement).style.getPropertyValue("--coin-x")).toBe(
      "calc(50% + 120px)"
    );
    expect(onOpenConversation).not.toHaveBeenCalled();
    await act(async () => (coin as HTMLElement).click());
    expect(coin.hasAttribute("data-selected")).toBe(true);
    expect(onOpenConversation).not.toHaveBeenCalled();
  });

  it("keeps a selected coin highlighted through a throw, bounce and landing", async () => {
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      looseConversations: [
        {
          key: "loose",
          title: "Loose chat",
          latestAt: "2026-11-03T00:00:00Z",
          client: null
        }
      ],
      onOpenConversation: () => undefined
    });
    const coin = container.querySelector<HTMLElement>(".v1-home-floor-coin")!;
    const height = () => parseFloat(coin.style.getPropertyValue("--coin-y"));
    const resting = height();
    await act(async () => coin.click());
    await act(async () => {
      pointer(coin, "pointerdown", 0, 0);
      for (let step = 1; step <= 4; step += 1) {
        vi.advanceTimersByTime(16);
        pointer(coin, "pointermove", step * 10, -step * 30);
      }
    });
    expect(coin.dataset.motion).toBe("held");
    expect(coin.hasAttribute("data-selected")).toBe(true);
    await act(async () => {
      pointer(coin, "pointerup", 40, -120);
      coin.click();
    });
    const heights: number[] = [];
    const modes = new Set<string>();
    for (let frame = 0; frame < 400; frame += 1) {
      await act(async () => vi.advanceTimersByTime(16));
      heights.push(height());
      expect(coin.hasAttribute("data-selected")).toBe(true);
      modes.add(coin.dataset.motion!);
    }
    expect(modes.has("flying")).toBe(true);
    // It rises with the flick (to the ceiling of this unsized test stage),
    // then falls back to the floor.
    expect(Math.max(...heights)).toBeGreaterThan(resting + 40);
    expect(coin.dataset.motion).toBe("rest");
    expect(height()).toBe(resting);
    // Bounces: it leaves the floor again after first landing.
    const landed = heights.findIndex((value) => value === resting);
    expect(heights.slice(landed).some((value) => value > resting)).toBe(true);
    // Carried right by the throw.
    expect(coin.style.getPropertyValue("--coin-x")).not.toBe("calc(50% + 0px)");
  });

  it("keeps a flick's speed with 1,000 Hz pointer samples", async () => {
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      looseConversations: [
        {
          key: "loose",
          title: "Loose chat",
          latestAt: "2026-11-03T00:00:00Z",
          client: null
        }
      ],
      onOpenConversation: () => undefined
    });
    const coin = container.querySelector<HTMLElement>(".v1-home-floor-coin")!;
    const left = () => offsetOf(coin);
    await act(async () => {
      pointer(coin, "pointerdown", 0, 0);
      // A steady 1ms cadence, 3px per sample: 3,000px/s for 20ms.
      for (let step = 1; step <= 20; step += 1) {
        vi.advanceTimersByTime(1);
        pointer(coin, "pointermove", step * 3, 0);
      }
      pointer(coin, "pointerup", 60, 0);
    });
    const released = left();
    await act(async () => vi.advanceTimersByTime(100));
    // Carried on in the flick's direction instead of dropping straight down.
    expect(left()).toBeGreaterThan(released + 20);
  });

  describe("loose coin arrivals", () => {
    const looseProps = (loose: HomeLooseConversationInput[]) => ({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      conversations: [],
      looseConversations: loose,
      onOpenConversation: () => undefined
    });
    type HomeLooseConversationInput = {
      key: string;
      aliases?: string[];
      title: string;
      latestAt: string;
      client: "codex" | null;
    };
    const item = (key: string, aliases: string[] = []) => ({
      key,
      aliases,
      title: key,
      latestAt: "2026-11-03T00:00:00Z",
      client: null
    });
    const coinFor = (key: string) =>
      container.querySelector<HTMLElement>(
        `[data-coin-conversation="${key}"]`
      )!;

    it("throws the first Conversation to arrive on a loaded, empty floor", async () => {
      await render(looseProps([]));
      await render(looseProps([item("first")]));
      expect(coinFor("first").dataset.motion).toBe("flying");
    });

    it("does not throw a Conversation again when it gets its permanent key", async () => {
      await render(looseProps([item("draft")]));
      await render(looseProps([item("real", ["draft"])]));
      expect(coinFor("real").dataset.motion).toBe("rest");
    });

    it("waits for the complete inventory before treating coins as new", async () => {
      // A named-Project preview shows the floor before the old Conversations
      // are all there; none of them are arrivals when the full list lands.
      await render({ ...looseProps([item("old-a")]), conversationScope: null });
      await render({
        ...looseProps([item("old-a"), item("old-b"), item("old-c")]),
        conversationScope: "home"
      });
      for (const key of ["old-a", "old-b", "old-c"])
        expect(coinFor(key).dataset.motion).toBe("rest");
      // A genuinely new one after that is still thrown.
      await render(
        looseProps([item("old-a"), item("old-b"), item("old-c"), item("new")])
      );
      expect(coinFor("new").dataset.motion).toBe("flying");
    });

    it("places reduced-motion arrivals in free spots", async () => {
      reducedMotion = true;
      await render(looseProps([]));
      const arrivals = Array.from({ length: 12 }, (_, i) => item(`conv-${i}`));
      await render(looseProps(arrivals));
      const spots = arrivals.map(({ key }) => {
        const coin = coinFor(key);
        expect(coin.dataset.motion).toBe("rest");
        return {
          x: offsetOf(coin),
          depth: parseFloat(coin.style.getPropertyValue("--coin-depth")) * 26
        };
      });
      for (const [i, a] of spots.entries())
        for (const b of spots.slice(i + 1))
          expect(
            Math.abs(a.x - b.x) >= 14 || Math.abs(a.depth - b.depth) >= 7
          ).toBe(true);
    });

    const measureStage = (initialWidth: number) => {
      let width = initialWidth;
      let measure: () => void;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            measure = callback;
          }
          observe() {}
          disconnect() {}
        }
      );
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect"
      ).mockImplementation(function (this: HTMLElement) {
        if (this.matches(".v1-home-stage, .v1-home-floor"))
          return new DOMRect(0, 0, width, width ? 500 : 0);
        return new DOMRect();
      });
      return async (nextWidth: number) => {
        width = nextWidth;
        await act(async () => measure());
      };
    };

    const spotOf = (key: string) => {
      const coin = coinFor(key);
      expect(coin.dataset.motion).toBe("rest");
      return {
        x: offsetOf(coin),
        lane: parseFloat(coin.style.getPropertyValue("--coin-depth")) * 26
      };
    };

    const bottom = (button: HTMLElement) =>
      parseFloat(button.style.getPropertyValue("--coin-y"));

    it.each([false, true])(
      "keeps rolls and released coins on their overlapping plane after throws (reduced motion: %s)",
      async (reduced) => {
        reducedMotion = reduced;
        const resize = measureStage(900);
        const onDropConversation = vi.fn(async () => true);
        const rows = Array.from({ length: 84 }, (_, i) => ({
          ...item(String(i).padStart(3, "0")),
          // The older end of the recent scatter shares depth with rolls.
          latestAt: i < 24 ? "2026-10-05" : "2026-09-01"
        }));
        await render({ ...looseProps(rows), onDropConversation });
        const rollButtons = () =>
          Array.from(
            container.querySelectorAll<HTMLButtonElement>(".v1-home-roll")
          );
        const front = rows.slice(0, 24).map((row) => coinFor(row.key));
        const backmost = front.reduce((a, b) =>
          bottom(a) > bottom(b) ? a : b
        );
        const floor =
          bottom(backmost) - spotOf(backmost.dataset.coinConversation!).lane;
        expect(backmost.hasAttribute("data-back")).toBe(false);
        const rolls = rollButtons();
        expect(rolls).toHaveLength(3);
        expect(new Set(rolls.map(bottom)).size).toBeGreaterThan(1);
        expect(rolls.some((roll) => bottom(roll) < bottom(backmost))).toBe(
          true
        );
        expect(rolls.every((roll) => roll.hasAttribute("data-back"))).toBe(
          true
        );
        for (const roll of rolls) {
          for (const coin of front) {
            expect(
              bottom(roll) - bottom(coin) >= 12 ||
                bottom(coin) - bottom(roll) >= 22 ||
                Math.abs(offsetOf(coin) - offsetOf(roll)) >= 26
            ).toBe(true);
          }
        }
        const roll = rolls[0]!;
        const initialX = offsetOf(roll),
          lane = bottom(roll);
        const toss = async (button: HTMLElement) => {
          const x = 450 + offsetOf(button);
          const direction = x < 450 ? 1 : -1;
          await act(async () => {
            pointer(button, "pointerdown", x, 300);
            for (let i = 1; i <= 5; i++) {
              vi.advanceTimersByTime(16);
              pointer(
                button,
                "pointermove",
                x + direction * i * 22,
                300 - i * 20
              );
            }
          });
          expect(button.dataset.motion).toBe("held");
          await act(async () => {
            pointer(button, "pointerup", x + direction * 110, 200);
            button.click();
          });
          if (!reduced) {
            await act(async () => vi.advanceTimersByTime(32));
            expect(button.dataset.motion).toBe("flying");
            await act(async () => vi.advanceTimersByTime(3000));
          }
          expect(button.dataset.motion).toBe("rest");
        };
        await act(async () => roll.click());
        await toss(roll);
        expect(roll.getAttribute("aria-pressed")).toBe("true");
        expect(bottom(roll)).toBe(lane);
        const landed = offsetOf(roll);
        expect(landed).not.toBe(initialX);
        const action = (text: string) =>
          Array.from(
            container.querySelectorAll<HTMLButtonElement>(
              ".v1-home-inspector button"
            )
          ).find((button) => button.textContent?.trim() === text)!;
        await act(async () => action("Unroll coins").click());
        await act(async () => vi.advanceTimersByTime(3000));
        const released = rows.slice(24, 44).map((row) => coinFor(row.key));
        expect(
          released.every(
            (coin) =>
              coin.dataset.motion === "rest" &&
              coin.hasAttribute("data-back") &&
              bottom(coin) >= floor + 18
          )
        ).toBe(true);
        const releasedLane = bottom(released[0]!);
        await toss(released[0]!);
        expect(bottom(released[0]!)).toBe(releasedLane);
        expect(container.querySelector(".v1-home-today")).not.toBeNull();
        expect(action("Roll up")).toBeUndefined();
        await act(async () => rollButtons()[0]!.click());
        expect(action("Unroll coins")).toBeTruthy();
        expect(action("Roll up")).toBeUndefined();
        await act(async () => released[0]!.click());
        await act(async () => action("Roll up").click());
        expect(offsetOf(rollButtons()[0]!)).toBe(landed);
        await resize(450);
        for (const group of rollButtons()) {
          expect(Math.abs(offsetOf(group))).toBeLessThanOrEqual(185);
          expect(bottom(group)).toBeGreaterThanOrEqual(floor + 18);
        }
        expect(onDropConversation).not.toHaveBeenCalled();
      }
    );

    it("keeps every untarnished coin in front and packs only complete rolls behind them", async () => {
      measureStage(900);
      const rows = Array.from({ length: 65 }, (_, i) => ({
        ...item(String(i).padStart(2, "0")),
        latestAt: i < 26 ? "2026-11-01" : "2026-09-01"
      }));
      await render(looseProps(rows));
      expect(
        container.querySelectorAll(".v1-home-floor-coin:not([data-back])")
      ).toHaveLength(26);
      expect(
        container.querySelectorAll(".v1-home-floor-coin[data-back]")
      ).toHaveLength(19);
      expect(coinFor("24").hasAttribute("data-back")).toBe(false);
      expect(coinFor("44").hasAttribute("data-back")).toBe(true);
      expect(container.querySelectorAll(".v1-home-roll")).toHaveLength(1);
      expect(
        container
          .querySelector(".v1-home-roll")
          ?.getAttribute("data-coin-group")
      ).toBe("45");
    });

    it("scatters recent coins by age and moves reactivated ones forward in place", async () => {
      const resize = measureStage(900);
      const daysAgo = (days: number) =>
        new Date(Date.now() - days * 86_400_000).toISOString();
      const rows = Array.from({ length: 24 }, (_, i) => ({
        ...item(String(i)),
        latestAt: daysAgo(i < 12 ? 2 : 28)
      }));
      await render(looseProps(rows));
      const checkDepth = () => {
        const lanes = rows.map(({ key }) => spotOf(key).lane);
        const newest = lanes.slice(0, 12);
        const oldest = lanes.slice(12);
        expect(new Set(newest).size).toBeGreaterThan(1);
        expect(new Set(oldest).size).toBeGreaterThan(1);
        expect(Math.max(...newest)).toBeLessThan(Math.min(...oldest));
      };
      checkDepth();
      await resize(650);
      checkDepth();
      const prior = spotOf("12");
      const stationary = spotOf("2");
      await render(
        looseProps(
          rows.map((row) =>
            row.key === "12" ? { ...row, latestAt: daysAgo(0) } : row
          )
        )
      );
      expect(spotOf("12").lane).toBeLessThan(prior.lane);
      expect(spotOf("2")).toEqual(stationary);
    });

    it("keeps the landing when a Conversation becomes active during a throw", async () => {
      measureStage(900);
      await render(looseProps([{ ...item("x"), latestAt: "2026-08-01" }]));
      const coin = coinFor("x");
      expect(coin.hasAttribute("data-back")).toBe(true);
      await act(async () => {
        pointer(coin, "pointerdown", 450 + offsetOf(coin), 400);
        pointer(coin, "pointermove", 600, 240);
        vi.advanceTimersByTime(130);
        pointer(coin, "pointerup", 600, 240);
        vi.advanceTimersByTime(32);
      });
      expect(coin.dataset.motion).toBe("flying");
      await render(looseProps([item("x")]));
      await act(async () => vi.advanceTimersByTime(3500));
      expect(coin.hasAttribute("data-back")).toBe(false);
      expect(spotOf("x").x).toBeCloseTo(150, 0);
    });

    it("moves a loose coin back at 30 days and forward on new activity without a rank change", async () => {
      measureStage(900);
      const old = { ...item("old"), latestAt: "2026-10-04T12:00:15Z" };
      const newer = item("new");
      await render(looseProps([old, newer]));
      const recent = () =>
        container.querySelector(".v1-home-unassigned")?.textContent;
      expect(recent()).toContain("2 recent conversations loose");
      const original = bottom(coinFor("old"));
      expect(coinFor("old").hasAttribute("data-back")).toBe(false);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(recent()).toContain("1 recent conversation loose");
      expect(bottom(coinFor("old"))).toBeGreaterThan(bottom(coinFor("new")));
      expect(coinFor("old").hasAttribute("data-back")).toBe(true);
      await render(looseProps([{ ...old, latestAt: "2026-11-02" }, newer]));
      expect(coinFor("old").hasAttribute("data-back")).toBe(false);
      expect(recent()).toContain("2 recent conversations loose");
      expect(bottom(coinFor("old"))).toBeLessThan(original);
    });

    it("measures inspector space when coins arrive after the Project preview", async () => {
      let captionResized: (() => void) | undefined;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private measure: () => void) {}
          observe(element: Element, options?: ResizeObserverOptions) {
            // Adding the floor changes only the caption padding.
            if (
              element.matches(".v1-home-caption") &&
              options?.box === "border-box"
            )
              captionResized = this.measure;
          }
          disconnect() {}
        }
      );
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect"
      ).mockImplementation(function (this: HTMLElement) {
        if (this.matches(".v1-home-stage")) return new DOMRect(0, 0, 900, 800);
        if (
          this.matches(".v1-home-caption") &&
          this.previousElementSibling?.matches(".v1-home-floor")
        )
          return new DOMRect(0, 0, 460, 100);
        return new DOMRect();
      });
      await render({ ...looseProps([]), conversationScope: null });
      await render(looseProps([item("first")]));
      await act(async () => captionResized?.());
      const coin = coinFor("first");
      const bottom = () => parseFloat(coin.style.getPropertyValue("--coin-y"));
      const before = bottom();
      expect(before).toBeGreaterThan(100);
      await act(async () => coin.click());
      expect(
        container.querySelector(".v1-home-stage > .v1-home-inspector")
      ).not.toBeNull();
      expect(bottom()).toBe(before);
    });

    it("keeps a preview coin still when a new coin lands beside it", async () => {
      measureStage(900);
      // This key starts near the center and shares a lane with the new coin.
      const old = item("old-636");
      await render({ ...looseProps([old]), conversationScope: null });
      const preview = coinFor(old.key);
      const before = spotOf(old.key);
      await render(looseProps([old]));
      expect(coinFor(old.key)).toBe(preview);
      expect(spotOf(old.key)).toEqual(before);

      // Throw straight up so the new coin comes down beside the preview coin.
      vi.spyOn(Math, "random").mockReturnValue(0.25);
      await render(looseProps([old, item("new")]));
      expect(coinFor("new").dataset.motion).toBe("flying");
      expect(spotOf(old.key)).toEqual(before);
      await act(async () => vi.advanceTimersByTime(2000));
      expect(coinFor("new").dataset.motion).toBe("rest");
      expect(spotOf(old.key)).toEqual(before);
    });

    it.each([900, 0])(
      "separates clamped floor coins on measuring 600px after width %i",
      async (initialWidth) => {
        const resize = measureStage(initialWidth);
        await render(
          looseProps([item("conv-10"), item("conv-13"), item("loose")])
        );
        const first = spotOf("conv-10");
        const second = spotOf("conv-13");
        const inBounds = spotOf("loose");
        expect(first.x).toBeGreaterThan(260);
        expect(second.x).toBeGreaterThan(260);

        await resize(600);
        const clamped = spotOf("conv-10");
        const moved = spotOf("conv-13");
        expect(spotOf("loose")).toEqual(inBounds);
        expect(clamped).toEqual({ x: 260, lane: first.lane });
        expect(Math.abs(moved.x)).toBeLessThanOrEqual(260);
        expect(
          Math.abs(clamped.x - moved.x) >= 14 ||
            Math.abs(clamped.lane - moved.lane) >= 7
        ).toBe(true);

        await resize(900);
        expect(spotOf("conv-10")).toEqual(clamped);
        expect(spotOf("conv-13")).toEqual(moved);
      }
    );

    it("reserves in-bounds spots before clamping earlier cached coins", async () => {
      const resize = measureStage(900);
      await render(looseProps([item("conv-10"), item("conv-81")]));
      const inBounds = spotOf("conv-81");
      await resize(600);
      expect(spotOf("conv-81")).toEqual(inBounds);
      const moved = spotOf("conv-10");
      expect(
        Math.abs(inBounds.x - moved.x) >= 14 ||
          Math.abs(inBounds.lane - moved.lane) >= 7
      ).toBe(true);
    });

    it("finds a free spot when resize placement samples all clash", async () => {
      const resize = measureStage(900);
      const keys = Array.from(
        { length: 25 },
        (_, i) => `seed-483-conv-${i}`
      ).sort();
      await render(looseProps(keys.map((key) => item(key))));
      await resize(600);
      const spots = keys.map(spotOf);
      for (const [i, a] of spots.entries())
        for (const b of spots.slice(i + 1))
          expect(
            Math.abs(a.x - b.x) >= 14 || Math.abs(a.lane - b.lane) >= 7
          ).toBe(true);
    });

    it.each([false, true])(
      "uses measured bounds for a thrown coin (resize during flight: %s)",
      async (duringFlight) => {
        const resize = measureStage(900);
        await render(looseProps([item("loose")]));
        const coin = coinFor("loose");
        await act(async () => {
          pointer(coin, "pointerdown", 450, 100);
          pointer(coin, "pointermove", 810, 100);
          pointer(coin, "pointerup", 810, 100);
          vi.advanceTimersByTime(16);
        });
        expect(coin.dataset.motion).toBe("flying");
        if (duringFlight) {
          await resize(600);
          expect(coinFor("loose")).toBe(coin);
          expect(coin.dataset.motion).toBe("flying");
        }
        await act(async () => vi.advanceTimersByTime(2000));
        if (!duringFlight) {
          expect(spotOf("loose").x).toBe(360);
          await resize(600);
        }
        const corrected = spotOf("loose");
        expect(corrected.x).toBe(260);
        await resize(900);
        expect(spotOf("loose")).toEqual(corrected);
      }
    );

    it("leaves a landed coin at rest when the stage changes under it", async () => {
      await render(looseProps([]));
      await render(looseProps([item("landed")]));
      expect(coinFor("landed").dataset.motion).toBe("flying");
      for (let frame = 0; frame < 600; frame += 1)
        await act(async () => vi.advanceTimersByTime(16));
      const rest = coinFor("landed").style.getPropertyValue("--coin-x");
      expect(coinFor("landed").dataset.motion).toBe("rest");
      // Projects appear: the solo stage becomes the Projects stage.
      await render({
        ...looseProps([item("landed")]),
        entries: [entry("koed", "2026-11-03T11:59:00Z")],
        view: projectsView
      });
      expect(coinFor("landed").dataset.motion).toBe("rest");
      expect(coinFor("landed").style.getPropertyValue("--coin-x")).toBe(rest);
    });

    it("leaves coins already on the floor at load at rest", async () => {
      await render(looseProps([item("old")]));
      expect(coinFor("old").dataset.motion).toBe("rest");
    });
  });

  it("spins a Kin by dragging without opening its Project", async () => {
    const onOpenProject = vi.fn();
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      onOpenProject
    });
    await act(async () => {
      pointer(kin("koed"), "pointerdown", 0);
      pointer(kin("koed"), "pointermove", 40);
      pointer(kin("koed"), "pointerup", 40);
      kin("koed").click();
    });
    expect(onOpenProject).not.toHaveBeenCalled();
    expect(kin("koed").getAttribute("aria-pressed")).toBe("false");
    await act(async () => kin("koed").click());
    expect(kin("koed").getAttribute("aria-pressed")).toBe("true");
    expect(onOpenProject).not.toHaveBeenCalled();
  });

  it("accepts a new Kin drag after pointer capture is lost", async () => {
    const onOpenProject = vi.fn();
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      onOpenProject
    });
    await act(async () => {
      pointer(kin("koed"), "pointerdown", 0);
      pointer(kin("koed"), "lostpointercapture", 0);
      pointer(kin("koed"), "pointerdown", 0, 0, 2);
      pointer(kin("koed"), "pointermove", 40, 0, 2);
      pointer(kin("koed"), "pointerup", 40, 0, 2);
      kin("koed").click();
    });
    expect(onOpenProject).not.toHaveBeenCalled();
  });

  it("releases timed-out Kin capture and accepts another drag", async () => {
    const onOpenProject = vi.fn();
    const begin = vi.spyOn(KinSpin.prototype, "begin");
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      onOpenProject
    });
    const button = kin("koed");
    let captured = false;
    button.setPointerCapture = () => {
      captured = true;
    };
    button.hasPointerCapture = () => captured;
    button.releasePointerCapture = () => {
      captured = false;
    };
    await act(async () => pointer(button, "pointerdown", 0));
    expect(captured).toBe(true);
    await act(async () => {
      (begin.mock.contexts[0] as KinSpin).step(2, false);
      vi.advanceTimersByTime(50);
    });
    expect(captured).toBe(false);
    await act(async () => {
      pointer(button, "pointerdown", 0, 0, 2);
      pointer(button, "pointermove", 40, 0, 2);
      pointer(button, "pointerup", 40, 0, 2);
      button.click();
    });
    expect(onOpenProject).not.toHaveBeenCalled();
  });

  it("uses the legacy profile for the solo host and the Project ID for an uncustomized Kin", async () => {
    const oldAgent = {
      name: "Pip",
      look: parseAgentLook('{"shape":"tall","color":"mint"}')
    };
    await render({ entries: [], view: { kind: "empty", warnings: [] } });
    expect(container.textContent).toContain("Koed");
    await render({
      entries: [],
      view: { kind: "empty", warnings: [] },
      agent: oldAgent
    });
    expect(
      container
        .querySelector(".v1-home-host .v1-pixelkin")
        ?.getAttribute("data-kin-colour")
    ).toBe(oldAgent.look.palette.base);
    const spin = vi.spyOn(KinSpin.prototype, "move");
    const host = container.querySelector<HTMLElement>(".v1-home-host")!;
    await act(async () => {
      pointer(host, "pointerdown", 0);
      pointer(host, "pointermove", 40);
      pointer(host, "pointerup", 40);
    });
    expect(spin).toHaveBeenCalledWith(40, expect.any(Number));
    await render({
      entries: [entry("older", "2026-11-03T09:00:00Z")],
      agent: oldAgent
    });
    expect(
      kin("older")
        .querySelector(".v1-pixelkin")
        ?.getAttribute("data-kin-colour")
    ).toBe(projectKinLook("older").palette.base);
  });

  it("keeps the saved Kin and its destination together through a rename and rerank", async () => {
    const onOpenProject = vi.fn();
    const saved = {
      shape: "capsule",
      colour: "#123456",
      personality: "sleepy"
    } as const;
    const a = { ...entry("a", "2026-11-03T11:00:00Z"), kin: saved };
    const b = entry("b", "2026-11-03T09:00:00Z");
    await render({ entries: [a, b], onOpenProject });
    expect(front("a")).toBe(true);
    const otherColour = kin("b")
      .querySelector(".v1-pixelkin")!
      .getAttribute("data-kin-colour");
    await render({
      entries: [
        { ...a, name: "Renamed" },
        { ...b, latestAt: "2026-11-03T11:59:00Z" }
      ],
      onOpenProject
    });
    await act(async () => vi.advanceTimersByTime(HOME_RERANK_MS));
    expect(front("b")).toBe(true);
    expect(
      kin("Renamed").querySelector(
        '[data-kin-shape="capsule"][data-kin-colour="#123456"]'
      )
    ).not.toBeNull();
    expect(
      kin("b").querySelector(".v1-pixelkin")!.getAttribute("data-kin-colour")
    ).toBe(otherColour);
    await act(async () => {
      secondClick(kin("Renamed"));
      secondClick(kin("b"));
    });
    expect(onOpenProject.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("opens a Project from its preview or a double click on its Kin", async () => {
    const onOpenProject = vi.fn();
    await render({
      entries: [entry("koed", "2026-11-03T11:59:00Z")],
      onOpenProject
    });
    await act(async () => kin("koed").click());
    expect(onOpenProject).not.toHaveBeenCalled();
    expect(previewAction().textContent?.trim()).toBe("Open Project");
    await act(async () => previewAction().click());
    await act(async () => {
      secondClick(kin("koed"));
    });
    expect(onOpenProject.mock.calls).toEqual([["koed"], ["koed"]]);
  });

  it("shows a plain count of recent unassigned Conversations, excluding rolls, chests and older loose coins", async () => {
    const looseConversations = Array.from({ length: 314 }, (_, i) => ({
      key: String(i),
      title: String(i),
      client: null,
      latestAt: i < 27 ? "2026-11-01" : "2026-01-01"
    }));
    await render({
      entries: [entry("Koed", "2026-11-01")],
      looseConversations,
      onOpenConversation: vi.fn()
    });
    const total = container.querySelector(".v1-home-unassigned")!;
    expect(total.textContent).toBe("27 recent conversations loose");
    expect(total.closest("button, [role=button]")).toBeNull();
    expect(total.hasAttribute("aria-expanded")).toBe(false);
  });

  it("counts local calendar days and keeps recently active unassigned Conversations across midnight", async () => {
    const time = new Date(2026, 6, 30, 23, 59, 45);
    vi.setSystemTime(time);
    const latestAt = time.toISOString();
    const older = new Date(2026, 6, 29, 23, 59, 59).toISOString();
    const shared = {
      key: "multi",
      aliases: [],
      title: "Shared",
      client: "pi" as const,
      latestAt,
      projectIds: ["one", "two"]
    };
    const loose = {
      key: "free",
      aliases: [],
      title: "Free",
      client: null,
      latestAt: older,
      projectIds: []
    };
    const props = {
      entries: [
        entry("one", latestAt),
        entry("two", latestAt),
        entry("old", older)
      ],
      conversations: [shared, loose],
      looseConversations: [loose],
      onOpenConversation: vi.fn()
    };
    const today = () => container.querySelector(".v1-home-today")?.textContent;
    await render({ ...props, activityReady: false });
    expect(today()).toContain("Loading loose conversations");
    expect(container.querySelector(".v1-home-unassigned")).toBeNull();
    await render(props);
    expect(today()).toContain("Today");
    expect(today()).toContain("1 Conversation");
    expect(today()).toContain("2 Projects");
    expect(today()).toContain("1 recent conversation loose");
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(today()).toContain("0 Conversations");
    expect(today()).toContain("0 Projects");
    expect(today()).toContain("1 recent conversation loose");
  });

  it("switches one inspector between Projects, clients and coins, with keyboard access to actions", async () => {
    const latestAt = "2026-11-03T11:59:00Z";
    const assigned = {
      key: "a",
      title: "Recent chat",
      client: "pi" as const,
      aliases: [],
      projectIds: ["koed"],
      latestAt
    };
    const free = { ...assigned, key: "b", projectIds: [], title: "Unassigned" };
    const other = { ...free, key: "c", client: "codex" as const };
    const onOpenAiClient = vi.fn();
    const onOpenConversation = vi.fn();
    const props = {
      entries: [{ ...entry("koed", latestAt), anchorCount: 2 }],
      clients: [
        {
          id: "pi" as const,
          name: "Pi",
          state: "connected" as const,
          label: "Connected",
          version: null
        }
      ],
      conversations: [assigned, free, other],
      looseConversations: [free, other],
      onOpenAiClient,
      onOpenConversation
    };
    await render(props);
    const bar = () => container.querySelector(".v1-home-inspector")!;
    const client =
      container.querySelector<HTMLButtonElement>(".v1-home-keycap")!;
    const coin = container.querySelector<HTMLButtonElement>(
      '[data-coin-conversation="b"]'
    )!;
    await act(async () => kin("koed").click());
    expect(bar().textContent).toContain("1 Conversation · 2 Anchors");
    expect(bar().textContent).toContain("Latest · Recent chat");
    await act(async () => {
      client.focus();
      client.click();
    });
    expect(kin("koed").getAttribute("aria-pressed")).toBe("false");
    expect(onOpenAiClient).not.toHaveBeenCalled();
    expect(bar().textContent).toContain("2 Conversations · 1 unassigned");
    expect(bar().textContent).toContain("Last active 1m ago");
    expect(container.querySelectorAll("[data-client-match]")).toHaveLength(1);
    expect(coin.hasAttribute("data-client-match")).toBe(true);
    const press = (key: string) =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      );
    await act(async () => {
      press("Tab");
    });
    expect(document.activeElement).toBe(previewAction());
    await act(async () => {
      press("Escape");
    });
    expect(document.activeElement).toBe(client);
    expect(container.querySelector(".v1-home-today")).not.toBeNull();
    await act(async () => client.click());
    await act(async () => {
      secondClick(client);
    });
    expect(onOpenAiClient).toHaveBeenCalledWith("pi", client);
    await act(async () => coin.click());
    expect(client.getAttribute("aria-pressed")).toBe("false");
    expect(bar().querySelector("h3")?.textContent).toBe("Unassigned");
    expect(container.querySelector("[data-client-match]")).toBeNull();
    await act(async () => {
      secondClick(coin);
    });
    expect(onOpenConversation).toHaveBeenCalledWith("b");
    await act(async () => client.click());
    await render({ ...props, clients: [] });
    expect(container.querySelector(".v1-home-today")).not.toBeNull();
  });

  it("shows the Projects stage without a separate heading or total Project count", async () => {
    await render({
      entries: Array.from({ length: 10 }, (_, i) =>
        entry(
          `p${i}`,
          new Date(Date.now() - (i < 3 ? 0 : 172_800_000)).toISOString()
        )
      )
    });
    expect(container.textContent).not.toContain("Your Projects");
    expect(container.querySelector(".v1-home-today")?.textContent).toContain(
      "3 Projects"
    );
    expect(container.textContent).not.toContain("10 Projects");
    expect(container.textContent).not.toContain("captured events");
    expect(container.querySelector(".v1-home-caption")?.textContent).toBe("");
  });

  it("puts the most recently active Project in front", async () => {
    await render({
      entries: [
        entry("older", "2026-11-03T09:00:00Z"),
        entry("newer", "2026-11-03T11:00:00Z")
      ]
    });
    expect(front("newer")).toBe(true);
  });

  it("holds the order while the pointer is over the stage, then re-ranks", async () => {
    await render({
      entries: [
        entry("a", "2026-11-03T11:00:00Z"),
        entry("b", "2026-11-03T09:00:00Z")
      ]
    });
    const stage = container.querySelector(".v1-home-stage")!;
    await act(async () => {
      stage.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    await render({
      entries: [
        entry("a", "2026-11-03T11:00:00Z"),
        entry("b", "2026-11-03T11:59:00Z")
      ]
    });
    await act(async () => vi.advanceTimersByTime(HOME_RERANK_MS * 2));
    expect(front("a")).toBe(true);
    await act(async () => {
      stage.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTime(HOME_RERANK_MS));
    expect(front("b")).toBe(true);
  });

  it("feeds a Kin when its count rises, but not on first load", async () => {
    await render({ entries: [entry("a", "2026-11-03T11:00:00Z", 10)] });
    expect(container.querySelector(".v1-home-feed")).toBeNull();
    await render({ entries: [entry("a", "2026-11-03T12:00:00Z", 14)] });
    expect(container.querySelector(".v1-home-feed b")?.textContent).toBe("+4");
  });

  it("skips tile drops under reduced motion but still updates counts", async () => {
    reducedMotion = true;
    await render({ entries: [entry("a", "2026-11-03T11:00:00Z", 10)] });
    await render({ entries: [entry("a", "2026-11-03T12:00:00Z", 14)] });
    expect(container.querySelector(".v1-home-feed")).toBeNull();
    expect(kin("a").getAttribute("aria-label")).toContain("14 captured events");
  });

  it("shows ingestion counts with an indeterminate bar until the total is known", async () => {
    await render({
      entries: [],
      clients: [
        {
          id: "codex",
          name: "Codex",
          state: "connected",
          label: "Connected",
          version: null
        },
        {
          id: "claude",
          name: "Claude Code",
          state: "detected",
          label: "Detected · not connected",
          version: "2.1.312"
        }
      ],
      view: {
        kind: "ingesting",
        warnings: [],
        ingestion: {
          active: true,
          finished: 4,
          selected: null,
          clients: [
            {
              id: "codex",
              name: "Codex",
              lifecycle: "running",
              selected: null,
              completed: 2,
              skipped: 0,
              lastErrorCode: null,
              lastProgressAt: "2026-11-03T11:59:00Z",
              activity: { recordsRead: 45, embedded: 7, eligible: 20 },
              stuck: false
            },
            {
              id: "claude",
              name: "Claude Code",
              lifecycle: "failed",
              selected: 8,
              completed: 1,
              skipped: 1,
              lastErrorCode: "historical_ingestion_pass_failed",
              stuck: false
            }
          ]
        }
      }
    });
    expect(container.querySelector("[title]")?.getAttribute("title")).toContain(
      "newest first"
    );
    expect(container.querySelector(".v1-home-spinner")).not.toBeNull();
    expect(container.querySelector(".v1-pixelkin")).toBeNull();
    expect(container.textContent).toContain("4 found conversations processed");
    expect(container.textContent).toContain(
      "Reading history · 45 records read"
    );
    expect(container.textContent).toContain(
      "Making memories searchable · 7 of 20 items indexed so far"
    );
    const help = container.querySelector<HTMLButtonElement>(
      '[aria-label="Why conversations are skipped"]'
    )!;
    await act(async () => help.click());
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain(
      "too large or invalid"
    );
    await act(async () =>
      help.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
    );
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    // One line: finished already includes skipped, so there is no separate
    // completed count; the "?" help sits after the skipped part.
    expect(container.textContent).toContain(
      "4 found conversations processed · 1 skipped"
    );
    expect(container.textContent).not.toContain("completed");
    expect(container.textContent).not.toContain("Last activity");
    const bar = container.querySelector('[role="progressbar"]')!;
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    expect(bar.hasAttribute("data-indeterminate")).toBe(true);
    // History preparation uses the same spinner, without a separate Kin stage.
    expect(
      container.querySelector('button[aria-label="Open Project koed"]')
    ).toBeNull();
    expect(container.querySelector("[data-coin-target]")).toBeNull();
  });

  const reading = (
    completed: number
  ): Extract<HomeView, { kind: "ingesting" }> => ({
    kind: "ingesting",
    warnings: [],
    ingestion: {
      active: true,
      finished: completed,
      selected: 10,
      clients: [
        {
          id: "codex",
          name: "Codex",
          lifecycle: "running",
          selected: 10,
          completed,
          skipped: 0,
          lastErrorCode: null,
          stuck: false
        }
      ]
    }
  });
  const projectReading = (completed: number): HomeView => ({
    kind: "projects",
    warnings: [],
    ingestion: reading(completed).ingestion
  });
  const codexClient = {
    id: "codex" as const,
    name: "Codex",
    state: "connected" as const,
    label: "Connected",
    version: null
  };

  it("keeps the spinner mounted through history preparation and opens Projects directly", async () => {
    await render({ entries: [], view: { kind: "loading" } });
    const spinner = container.querySelector(".v1-home-spinner");
    await render({ entries: [], view: reading(2) });
    expect(container.querySelector(".v1-home-spinner")).toBe(spinner);
    expect(container.textContent).toContain("Making room for your Projects");
    expect(container.textContent).not.toContain("Hatching");
    expect(container.querySelector(".v1-pixelkin")).toBeNull();
    await render({
      entries: [entry("a", "2026-11-03T11:00:00Z")],
      view: projectsView
    });
    expect(container.querySelector(".v1-home-stage-top")).not.toBeNull();
    expect(container.querySelector(".v1-home-spinner")).toBeNull();
  });

  it("keeps startup progress separate from the window's Chief of Staff avatar", async () => {
    await render({ entries: [], view: reading(2), showStageHost: false });
    expect(
      container.querySelector('.v1-home-progress [role="progressbar"]')
    ).not.toBeNull();
    expect(
      container.querySelector(".v1-home-progress .v1-pixelkin")
    ).toBeNull();
    await render({
      entries: [],
      view: { kind: "empty", warnings: [] },
      showStageHost: false
    });
    expect(container.querySelector(".v1-home-host .v1-pixelkin")).toBeNull();
  });

  it("does not produce coins when only ingestion progress rises", async () => {
    await render({ entries: [], view: reading(2), clients: [codexClient] });
    expect(container.querySelector(".v1-home-coin")).toBeNull();
    await render({ entries: [], view: reading(4), clients: [codexClient] });
    expect(container.querySelector(".v1-home-coin")).toBeNull();
    await render({ entries: [], view: reading(4), clients: [codexClient] });
    expect(container.querySelector(".v1-home-coin")).toBeNull();
  });

  it("drops no coins under reduced motion", async () => {
    reducedMotion = true;
    const animate = vi.fn();
    Object.assign(HTMLElement.prototype, { animate });
    await render({
      entries: [entry("existing", "2026-11-03T11:00:00Z")],
      view: projectReading(2),
      clients: [codexClient]
    });
    await render({
      entries: [entry("existing", "2026-11-03T11:00:00Z")],
      view: projectReading(6),
      clients: [codexClient]
    });
    expect(container.querySelector(".v1-home-coin")).toBeNull();
    expect(animate).not.toHaveBeenCalled();
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  // A Project Kin for coins to fly to, added to the stage.
  const addProjectKin = async () => {
    const project = document.createElement("div");
    project.dataset.coinProject = "project";
    const kin = document.createElement("div");
    kin.className = "v1-pixelkin";
    project.append(kin);
    await act(async () => {
      container.querySelector(".v1-home-coins")!.parentElement!.append(project);
    });
  };

  it("flies a coin for a newly appearing sidebar Conversation, not ingestion progress", async () => {
    const animations: { onfinish: (() => void) | null; cancel: () => void }[] =
      [];
    Object.assign(HTMLElement.prototype, {
      animate: () => {
        const animation = { onfinish: null, cancel: () => undefined };
        animations.push(animation);
        return animation;
      }
    });
    const existing = {
      key: "old",
      aliases: ["old"],
      client: "codex" as const,
      projectIds: ["project"]
    };
    const added = {
      key: "new",
      aliases: ["new"],
      client: "codex" as const,
      projectIds: ["project"]
    };
    await render({
      entries: [entry("existing", "2026-11-03T11:00:00Z")],
      view: projectReading(2),
      clients: [codexClient],
      conversations: [existing]
    });
    await addProjectKin();
    await render({
      entries: [entry("existing", "2026-11-03T11:00:00Z")],
      view: projectReading(9),
      clients: [codexClient],
      conversations: [existing]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(0);
    await render({
      entries: [entry("existing", "2026-11-03T11:00:00Z")],
      view: projectReading(9),
      clients: [codexClient],
      conversations: [existing, added]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(1);
    await act(async () => animations.forEach((item) => item.onfinish?.()));
    expect(container.querySelector(".v1-home-coin")).toBeNull();
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  it("queues large batches and starts queued coins as flights finish", async () => {
    const animations: { onfinish: (() => void) | null; cancel: () => void }[] =
      [];
    Object.assign(HTMLElement.prototype, {
      animate: () => {
        const animation = { onfinish: null, cancel: () => undefined };
        animations.push(animation);
        return animation;
      }
    });
    const props = {
      entries: [entry("existing", "2026-11-03T11:00:00Z")],
      view: projectReading(2),
      clients: [codexClient],
      conversationScope: "one"
    };
    await render({ ...props, conversations: [] });
    await addProjectKin();
    const conversations = Array.from({ length: 12 }, (_, i) => ({
      key: `new-${i}`,
      aliases: [],
      client: "codex" as const,
      projectIds: ["project"]
    }));
    await render({ ...props, conversations });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(4);
    await act(async () => animations[0]?.onfinish?.());
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(4);
    expect(animations).toHaveLength(5);
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  it("flies only one coin for aliases in the same update", async () => {
    Object.assign(HTMLElement.prototype, {
      animate: () => ({ onfinish: null, cancel: () => undefined })
    });
    const props = {
      entries: [entry("existing", "2026-11-03T11:00:00Z")],
      view: projectReading(2),
      clients: [codexClient],
      conversationScope: "one"
    };
    await render({ ...props, conversations: [] });
    await addProjectKin();
    await render({
      ...props,
      conversations: [
        {
          key: "first",
          aliases: ["shared"],
          client: "codex",
          projectIds: ["project"]
        },
        {
          key: "second",
          aliases: ["shared"],
          client: "codex",
          projectIds: ["project"]
        }
      ]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(1);
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  it.each(["keycap", "kin"])(
    "retries when %s appears last without a render",
    async (last) => {
      Object.assign(HTMLElement.prototype, {
        animate: () => ({ onfinish: null, cancel: () => undefined })
      });
      const props = {
        entries: [entry("existing", "2026-11-03T11:00:00Z")],
        view: projectReading(2),
        clients: [codexClient],
        conversationScope: "one"
      };
      await render({ ...props, conversations: [] });
      const keycap = container.querySelector<HTMLElement>(
        '.v1-home-keycap[data-client="codex"]'
      )!;
      const parent = keycap.parentElement!;
      await act(async () => keycap.remove());
      await render({
        ...props,
        conversations: [
          { key: "new", aliases: [], client: "codex", projectIds: ["project"] }
        ]
      });
      const project = document.createElement("div");
      project.dataset.coinProject = "project";
      await act(async () => {
        container
          .querySelector(".v1-home-coins")!
          .parentElement!.append(project);
      });
      const kin = document.createElement("div");
      kin.className = "v1-pixelkin";
      if (last === "keycap")
        await act(async () => {
          project.append(kin);
        });
      else
        await act(async () => {
          parent.append(keycap);
        });
      expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(0);
      if (last === "keycap")
        await act(async () => {
          parent.append(keycap);
        });
      else
        await act(async () => {
          project.append(kin);
        });
      expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(1);
      await act(async () => {
        project.append(document.createElement("div"));
      });
      expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(1);
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
  );

  it("throws a new loose Conversation as a floor coin, not a flying coin", async () => {
    const frames: Keyframe[][] = [];
    Object.assign(HTMLElement.prototype, {
      animate: (keyframes: Keyframe[]) => {
        frames.push(keyframes);
        return { onfinish: null, cancel: () => undefined };
      }
    });
    const props = {
      entries: [],
      view: { kind: "empty" as const, warnings: [] },
      clients: [codexClient],
      conversationScope: "one",
      onOpenConversation: () => undefined
    };
    const loose = (key: string) => ({
      key,
      title: key,
      latestAt: "2026-11-03",
      client: "codex" as const
    });
    await render({
      ...props,
      conversations: [
        { key: "old", aliases: [], client: "codex", projectIds: [] }
      ],
      looseConversations: [loose("old")]
    });
    const many = Array.from({ length: 30 }, (_, i) => loose(`c${i}`));
    await render({
      ...props,
      conversations: many.map(({ key }) => ({
        key,
        aliases: [],
        client: "codex" as const,
        projectIds: []
      })),
      looseConversations: [loose("old"), ...many]
    });
    // Recent arrivals all share the front plane.
    expect(container.querySelectorAll(".v1-home-floor-coin")).toHaveLength(31);
    expect(
      container.querySelectorAll(".v1-home-floor-coin[data-back]")
    ).toHaveLength(0);
    expect(container.querySelector(".v1-home-roll")).toBeNull();
    expect(frames).toHaveLength(0);
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  it("retries a new Conversation when its Project Kin appears later", async () => {
    Object.assign(HTMLElement.prototype, {
      animate: () => ({ onfinish: null, cancel: () => undefined })
    });
    const added = {
      key: "new",
      aliases: ["new"],
      client: "codex" as const,
      projectIds: ["project"]
    };
    const props = { clients: [codexClient], conversationScope: "one" };
    await render({
      ...props,
      entries: [],
      view: { kind: "empty", warnings: [] },
      conversations: []
    });
    await render({
      ...props,
      entries: [],
      view: { kind: "empty", warnings: [] },
      conversations: [added]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(0);
    await render({
      ...props,
      entries: [entry("project", "2026-11-03T12:00:00Z")],
      conversations: [added]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(1);
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  it("baselines hydration and scope changes, and skips missing clients", async () => {
    Object.assign(HTMLElement.prototype, {
      animate: () => ({ onfinish: null, cancel: () => undefined })
    });
    const conversation = (key: string, client: "codex" | null = "codex") => ({
      key,
      aliases: [key],
      client,
      projectIds: []
    });
    await render({
      entries: [],
      view: { kind: "empty", warnings: [] },
      clients: [codexClient],
      conversationScope: null,
      conversations: []
    });
    await render({
      entries: [],
      view: { kind: "empty", warnings: [] },
      clients: [codexClient],
      conversationScope: "one",
      conversations: [conversation("old")]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(0);
    await render({
      entries: [],
      view: { kind: "empty", warnings: [] },
      clients: [codexClient],
      conversationScope: "one",
      conversations: [conversation("old"), conversation("unknown", null)]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(0);
    await render({
      entries: [],
      view: { kind: "empty", warnings: [] },
      clients: [codexClient],
      conversationScope: "two",
      conversations: [conversation("other")]
    });
    expect(container.querySelectorAll(".v1-home-coin")).toHaveLength(0);
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  it("leaves the Projects stage clear of floating import controls", async () => {
    await render({
      entries: [entry("koed", "2026-11-03T11:00:00Z")],
      clients: [codexClient],
      view: projectReading(3)
    });
    expect(container.querySelector(".v1-home-keycap")).not.toBeNull();
    expect(container.textContent).not.toContain("Importing history");
    expect(container.querySelector("[data-coin-target]")).not.toBeNull();
  });
  it("shows indexed history separately from pending summaries without blocking Home", async () => {
    const view = selectHomeView(
      homeStatus({
        historicalIngestion: {
          codex: {
            lifecycle: "running",
            selected: 3,
            completed: 0,
            skipped: 0,
            updatedAt: null,
            lastErrorCode: null,
            failingSince: null,
            activity: {
              recordsRead: 32,
              embedded: 12,
              eligible: 12,
              indexing: { indexed: 3, pendingSummaries: 3 }
            }
          }
        }
      }),
      []
    );
    expect(view.kind).toBe("empty");
    await render({ entries: [], clients: [codexClient], view });
    expect(container.textContent).toContain(
      "Your imported Conversations are searchable. LCM Summaries are still pending."
    );
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
  });

  it("keeps stalled history guidance on the shared loading screen", async () => {
    const client = (
      id: "codex" | "claude",
      name: string,
      lifecycle: "running" | "failed",
      completed: number,
      stuck: boolean
    ) => ({
      id,
      name,
      lifecycle,
      selected: null,
      completed,
      skipped: 0,
      lastErrorCode: null,
      stuck
    });
    await render({
      entries: [],
      view: {
        kind: "ingesting",
        warnings: [],
        ingestion: {
          active: true,
          finished: 1,
          selected: null,
          clients: [
            client("codex", "Codex", "running", 0, false),
            client("claude", "Claude Code", "failed", 1, true)
          ]
        }
      },
      clients: [
        {
          id: "codex",
          name: "Codex",
          state: "connected",
          label: "Connected",
          version: null
        },
        {
          id: "claude",
          name: "Claude Code",
          state: "connected",
          label: "Connected",
          version: null
        }
      ]
    });
    expect(container.querySelector(".v1-home-spinner")).not.toBeNull();
    expect(container.querySelector(".v1-pixelkin")).toBeNull();
    expect(container.textContent).toContain(
      "Claude Code history has stalled, so Koed keeps retrying."
    );
  });

  const claude = {
    id: "claude" as const,
    name: "Claude Code",
    state: "detected" as const,
    label: "Detected · not connected",
    version: "2.1.312"
  };

  const antigravity = {
    ...claude,
    id: "antigravity" as const,
    name: "Antigravity"
  };
  const click = async (label: string, scope: ParentNode = document.body) =>
    act(async () => {
      const button = [...scope.querySelectorAll("button")].find(
        (item) =>
          item.textContent === label ||
          item.getAttribute("aria-label") === label
      );
      expect(button).toBeDefined();
      button!.click();
    });

  it.each(["keycap", "empty stage"])(
    "connects Antigravity directly from the %s and keeps sign-in open across Home updates",
    async (entryPoint) => {
      const statusStore = new DesktopStatusStore();
      const check = vi.spyOn(statusStore, "runWithStatus").mockResolvedValue({
        result: { ok: true },
        status: { antigravity: { configured: true } } as never
      });
      const run = vi
        .spyOn(statusStore, "run")
        .mockResolvedValue({ ok: true, loginCommand: "example login" });
      const save = vi.fn();
      const writeText = vi.fn();
      vi.stubGlobal("koedDesktop", {
        localAiClients: { setMemoryModel: save },
        clipboard: { writeText }
      });
      await render({
        view: { kind: "empty", warnings: [] },
        entries: [],
        clients: [antigravity],
        statusStore
      });
      await click(
        "Connect Antigravity",
        container.querySelector(
          entryPoint === "keycap" ? ".v1-home-keycaps" : ".v1-home-actions"
        )!
      );
      expect(check).toHaveBeenCalledExactlyOnceWith("setup_antigravity", {
        operatorConsented: true
      });
      expect(container.querySelector(".v1-home-consent")).toBeNull();
      expect(run).not.toHaveBeenCalled();
      await render({ entries: [], clients: [], statusStore });
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain(
        "Your current Memory Model stays the same"
      );
      await click("Set up private profile", dialog);
      expect(run).toHaveBeenCalledWith("enable_antigravity_memory_profile", {
        operatorConsented: true
      });
      await click("Copy sign-in command", dialog);
      expect(writeText).toHaveBeenCalledWith("example login");
      await click("Check Antigravity", dialog);
      expect(dialog.textContent).toContain("Sign in from your terminal");
      check.mockResolvedValue({
        result: { ok: true },
        status: {
          antigravity: { details: { privateMemoryProfile: "selected" } },
          aiClients: {
            antigravity: {
              capabilities: [{ id: "local_synthesis", readiness: "ready" }]
            }
          }
        } as never
      });
      await click("Check Antigravity", dialog);
      expect(check).toHaveBeenLastCalledWith("check_antigravity");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(save).not.toHaveBeenCalled();
    }
  );

  it("can cancel the optional profile without undoing the Home connection", async () => {
    const statusStore = new DesktopStatusStore();
    const setup = vi.spyOn(statusStore, "runWithStatus").mockResolvedValue({
      result: { ok: true },
      status: { antigravity: { configured: true } } as never
    });
    await render({ entries: [], clients: [antigravity], statusStore });
    await click("Connect Antigravity");
    await click("Cancel");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(setup).toHaveBeenCalledExactlyOnceWith("setup_antigravity", {
      operatorConsented: true
    });
  });

  it.each(["App only", "already signed in", "failed setup"])(
    "skips Antigravity profile setup for %s",
    async (scenario) => {
      const statusStore = new DesktopStatusStore();
      vi.spyOn(statusStore, "runWithStatus").mockResolvedValue({
        result: { ok: scenario !== "failed setup", error: "Setup failed" },
        status: {
          antigravity: {
            configured: scenario !== "App only",
            details: {
              privateMemoryProfile:
                scenario === "already signed in" ? "selected" : "not_selected"
            }
          },
          antigravityApp: { configured: true },
          aiClients: {
            antigravity: {
              capabilities: [{ id: "local_synthesis", readiness: "ready" }]
            }
          }
        } as never
      });
      await render({ entries: [], clients: [antigravity], statusStore });
      await click("Connect Antigravity");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      if (scenario === "failed setup") {
        expect(container.textContent).toContain("Couldn’t connect Antigravity");
        expect(container.textContent).not.toContain("Setup failed");
        await click("View details");
        expect(container.querySelector("pre > code")?.textContent).toBe(
          "Setup failed"
        );
      }
    }
  );

  it("connects a detected AI Client from its keycap after consent", async () => {
    const statusStore = new DesktopStatusStore();
    const run = vi.spyOn(statusStore, "run").mockResolvedValue({ ok: true });
    const refresh = vi.spyOn(statusStore, "refresh").mockResolvedValue(null);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await render({
      entries: [entry("koed", "2026-11-03T11:00:00Z")],
      clients: [claude],
      statusStore
    });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Connect Claude Code"]'
        )!
        .click()
    );
    expect(run).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      "Set up the Claude Code integration?"
    );
    const confirm = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Set up Claude Code"
    )!;
    await act(async () => confirm.click());
    expect(run.mock.calls).toEqual([
      ["setup_claude", { operatorConsented: true }]
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("opens Grok Build status on demand from Home even without other clients", async () => {
    const invoke = vi.fn().mockResolvedValue({
      client: "grok-build",
      installations: [
        {
          installation: "cli",
          version: "2.0.21",
          profileKind: "custom",
          installed: true,
          connected: true,
          configured: true
        }
      ]
    });
    vi.stubGlobal("koedDesktop", {
      invoke,
      featureFlags: { grokBuildPreview: true }
    });
    await render({
      entries: [entry("koed", "2026-11-03T11:00:00Z")],
      clients: []
    });
    expect(invoke).not.toHaveBeenCalledWith("check_grok_build", undefined);
    await click("Manage Grok Build preview", container);
    expect(invoke).toHaveBeenCalledWith("check_grok_build", undefined);
    expect(document.body.textContent).toContain("CLI 2.0.21");
    expect(document.body.textContent).toContain("Custom GROK_HOME");
    await click("Done");
  });

  it("offers to connect detected AI Clients on an empty stage", async () => {
    await render({
      entries: [],
      clients: [claude],
      view: { kind: "empty", warnings: [] }
    });
    expect(container.textContent).toContain("Connect an AI Client");
    expect(
      [...container.querySelectorAll(".v1-home-actions button")].map(
        (button) => button.textContent
      )
    ).toEqual(["Connect Claude Code"]);
  });

  it("asks before running a command that needs consent", async () => {
    const statusStore = new DesktopStatusStore();
    const run = vi.spyOn(statusStore, "run").mockResolvedValue(undefined);
    vi.spyOn(statusStore, "refresh").mockResolvedValue(null);
    const problem = {
      id: "runtime",
      title: "Local runtime",
      message: "Postgres stopped.",
      action: {
        command: "runtime_install" as const,
        label: "Install runtime",
        requiresConsent: true
      }
    };
    await render({
      entries: [],
      statusStore,
      view: { kind: "attention", problems: [problem], primary: problem }
    });
    const button = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Install runtime"
    )!;
    await act(async () => button.click());
    expect(run).not.toHaveBeenCalled();
    const proceed = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Continue"
    )!;
    await act(async () => proceed.click());
    expect(run).toHaveBeenCalledWith("runtime_install", {
      operatorConsented: true
    });
  });

  it("repairs an AI Client from the Repair pill under its keycap", async () => {
    const statusStore = new DesktopStatusStore();
    const run = vi.spyOn(statusStore, "run").mockResolvedValue({ ok: true });
    vi.spyOn(statusStore, "refresh").mockResolvedValue(null);
    await render({
      entries: [entry("koed", "2026-11-03T11:00:00Z")],
      clients: [
        {
          id: "codex",
          name: "Codex",
          state: "attention",
          repairable: true,
          label: "Integration issue",
          detail:
            "Codex Koed integration points at a different Local AI Runtime.",
          version: null
        }
      ],
      statusStore,
      view: {
        kind: "projects",
        warnings: [],
        ingestion: {
          active: true,
          finished: 14,
          selected: 50,
          clients: [
            {
              id: "codex",
              name: "Codex",
              lifecycle: "waiting",
              selected: 50,
              completed: 14,
              skipped: 0,
              lastErrorCode: null,
              stuck: false
            }
          ]
        }
      }
    });
    // The keycap is the only place the problem is flagged.
    expect(container.querySelector(".v1-home-warnings")).toBeNull();
    const pills = container.querySelectorAll(".v1-home-keycaps .v1-home-pill");
    expect(pills).toHaveLength(1);
    const repair = pills[0] as HTMLButtonElement;
    expect(repair.getAttribute("aria-label")).toBe("Repair Codex");
    // The pill names the action; the reason waits for hover or focus.
    expect(repair.textContent).toBe("Repair");
    expect(repair.hasAttribute("title")).toBe(false);
    const described = document.getElementById(
      repair.getAttribute("aria-describedby")!
    )!;
    expect(described.hidden).toBe(true);
    expect(described.textContent).toBe("Integration issue");
    expect(container.textContent).not.toContain("a different Local AI Runtime");
    expect(container.querySelector(".v1-home-keycaps small")).toBeNull();
    await act(async () => repair.click());
    expect(run).not.toHaveBeenCalled();
    const confirm = container.querySelector<HTMLButtonElement>(
      '.v1-home-consent[role="dialog"] .v1-home-primary'
    )!;
    expect(confirm.textContent).toBe("Repair");
    await act(async () => confirm.click());
    expect(run.mock.calls).toEqual([
      ["repair_codex", { operatorConsented: true }]
    ]);
  });

  it.each(["keycap", "recovery"])(
    "names the Claude Code MCP Server entry before Home Repair from the %s",
    async (surface) => {
      const diagnostic =
        "Claude Code already has a user-scoped MCP server named custom-koed.";
      const status = homeStatus({
        claudeCode: {
          state: "needs_attention",
          detected: true,
          configured: false,
          message: diagnostic,
          details: { mcpEntryConflict: true, mcpName: "custom-koed" }
        },
        ...(surface === "recovery"
          ? {
              api: {
                ...homeStatus().api,
                state: "needs_attention" as const,
                message: "API unavailable."
              }
            }
          : {})
      });
      const projects = [entry("koed", "2026-11-03T11:00:00Z")];
      const statusStore = new DesktopStatusStore();
      const run = vi.spyOn(statusStore, "run").mockResolvedValue({ ok: true });
      vi.spyOn(statusStore, "refresh").mockResolvedValue(null);
      await render({
        entries: projects,
        clients: homeClients(status),
        statusStore,
        view: selectHomeView(status, projects)
      });
      const repair = [...container.querySelectorAll("button")].find(
        (button) =>
          (button.getAttribute("aria-label") ?? button.textContent) ===
          "Repair Claude Code"
      )!;
      expect(container.textContent).not.toContain(diagnostic);
      await act(async () => repair.click());
      expect(run).not.toHaveBeenCalled();
      expect(container.textContent).toContain(
        "replace the MCP Server entry named “custom-koed”"
      );
      const popup = () =>
        container.querySelector<HTMLElement>(".v1-home-consent");
      if (surface === "keycap") {
        expect(
          container.querySelector('[aria-label="View details for Claude Code"]')
        ).toBeNull();
        expect(popup()?.textContent).not.toContain(diagnostic);
        await click("View Details", popup()!);
        const details = document.querySelector<HTMLElement>(
          '[data-slot="dialog-popup"]'
        )!;
        expect(details.querySelector("pre > code")?.textContent).toBe(
          diagnostic
        );
        await click("Close", details);
        await click("Cancel repair", popup()!);
        expect(popup()).toBeNull();
        expect(document.activeElement).toBe(repair);
        expect(run).not.toHaveBeenCalled();
        await act(async () => repair.click());
      }
      const confirm = [
        ...(popup() ?? container).querySelectorAll<HTMLButtonElement>("button")
      ].find((button) => button.textContent === "Replace and repair")!;
      await act(async () => confirm.click());
      expect(run).toHaveBeenCalledExactlyOnceWith("repair_claude", {
        replaceMcpEntryNamed: "custom-koed",
        operatorConsented: true
      });
    }
  );

  it("only shows an unrepairable client's diagnostic after View details", async () => {
    await render({
      entries: [entry("koed", "2026-11-03T11:00:00Z")],
      clients: [
        {
          id: "claude",
          name: "Claude Code",
          state: "attention",
          repairable: false,
          modelProblem: true,
          label: "Capture unavailable",
          detail: "The transcript watcher stopped.",
          version: null
        }
      ],
      view: { kind: "projects", warnings: [] }
    });
    const pill = container.querySelector<HTMLElement>(
      ".v1-home-keycaps .v1-home-pill"
    )!;
    expect(pill.tagName).toBe("SPAN");
    expect(pill.textContent).toBe("Needs attention");
    expect(pill.tabIndex).toBe(0);
    expect(
      document.getElementById(pill.getAttribute("aria-describedby")!)
        ?.textContent
    ).toBe("Capture unavailable Memory Model unavailable");
    expect(container.querySelector(".v1-home-keycaps small")).toBeNull();
    expect(container.textContent).not.toContain(
      "The transcript watcher stopped."
    );
    expect(
      container.querySelector(".v1-home-keycap")?.getAttribute("title")
    ).toContain("Capture unavailable");
    const details = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View details for Claude Code"]'
    )!;
    await act(async () => details.click());
    expect(
      document.querySelector('[role="dialog"] pre code')?.textContent
    ).toBe("The transcript watcher stopped.");
  });

  it("closes the warnings list on an outside click or Escape", async () => {
    await render({
      entries: [entry("koed", "2026-11-03T11:00:00Z")],
      view: {
        kind: "projects",
        warnings: [
          {
            id: "capture-hook",
            title: "Capture Hook",
            message: "Capture Hook issue",
            detail: "Hook is quiet.",
            action: null
          }
        ]
      }
    });
    const chip = container.querySelector<HTMLButtonElement>(".v1-home-chip")!;
    const list = () => container.querySelector(".v1-home-problems");
    expect(chip.textContent).toBe("Check Capture Hook");
    await act(async () => chip.click());
    expect(list()).not.toBeNull();
    expect(list()?.textContent).toContain("Capture Hook issue");
    expect(list()?.textContent).not.toContain("Hook is quiet.");
    const details = [...list()!.querySelectorAll("button")].find(
      (button) => button.textContent === "View details"
    )!;
    await act(async () => details.click());
    expect(list()?.querySelector("pre code")?.textContent).toBe(
      "Hook is quiet."
    );
    // Inside the list stays open.
    await act(async () => {
      list()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(list()).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true })
      );
    });
    expect(list()).toBeNull();
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    await act(async () => chip.click());
    expect(list()).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(list()).toBeNull();
  });

  describe("dropping a floor coin on a Kin", () => {
    const loose = {
      key: "loose",
      title: "Loose chat",
      latestAt: "2026-11-03T00:00:00Z",
      client: null
    } as const;
    const press = (target: Element, type: string, clientX: number) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          button: 0,
          isPrimary: true,
          pointerId: 1,
          clientX,
          clientY: 0
        })
      );
    // happy-dom has no hit testing; the pointer is "over" whatever is set.
    let under: Element[] = [];
    beforeEach(() => {
      under = [];
      Object.defineProperty(document, "elementsFromPoint", {
        configurable: true,
        value: () => under
      });
    });
    afterEach(() => {
      delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
    });
    const setup = async (
      onDropConversation: (key: string, projectId: string) => Promise<boolean>
    ) => {
      reducedMotion = true;
      await render({
        entries: [entry("koed", "2026-11-03T11:59:00Z")],
        looseConversations: [loose],
        onOpenConversation: vi.fn(),
        onDropConversation
      });
      const coin = container.querySelector<HTMLElement>(".v1-home-floor-coin")!;
      await act(async () => {
        press(coin, "pointerdown", 0);
        press(coin, "pointermove", 60);
      });
      return { coin, target: kin("koed") };
    };

    it("adds the conversation only after half a second over the Kin", async () => {
      const onDrop = vi
        .fn<(key: string, projectId: string) => Promise<boolean>>()
        .mockResolvedValue(true);
      const { coin, target } = await setup(onDrop);
      under = [target];
      await act(async () => press(coin, "pointermove", 70));
      // Over the Kin, but not yet for long enough.
      expect(target.getAttribute("data-drop")).toBe("pending");
      await act(async () => vi.advanceTimersByTime(499));
      expect(target.getAttribute("data-drop")).toBe("pending");
      await act(async () => vi.advanceTimersByTime(1));
      expect(target.getAttribute("data-drop")).toBe("ready");
      expect(target.querySelector(".v1-home-kin-drop")?.textContent).toBe(
        "Add to koed"
      );
      await act(async () => press(coin, "pointerup", 70));
      expect(onDrop.mock.calls).toEqual([
        ["loose", target.dataset.dropProject]
      ]);
      expect(coin.dataset.motion).toBe("absorbed");
      expect(target.hasAttribute("data-drop")).toBe(false);
    });

    it("does nothing when let go before the wait is over", async () => {
      const onDrop = vi
        .fn<(key: string, projectId: string) => Promise<boolean>>()
        .mockResolvedValue(true);
      const { coin, target } = await setup(onDrop);
      under = [target];
      await act(async () => press(coin, "pointermove", 70));
      await act(async () => vi.advanceTimersByTime(300));
      await act(async () => press(coin, "pointerup", 70));
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(onDrop).not.toHaveBeenCalled();
      expect(coin.dataset.motion).toBe("rest");
      expect(target.hasAttribute("data-drop")).toBe(false);
    });

    it.each(["pointercancel", "lostpointercapture"])(
      "does not add the conversation when the drag ends with %s",
      async (type) => {
        const onDrop = vi
          .fn<(key: string, projectId: string) => Promise<boolean>>()
          .mockResolvedValue(true);
        const { coin, target } = await setup(onDrop);
        under = [target];
        await act(async () => press(coin, "pointermove", 70));
        await act(async () => vi.advanceTimersByTime(500));
        expect(target.getAttribute("data-drop")).toBe("ready");
        await act(async () => press(coin, type, 70));
        expect(onDrop).not.toHaveBeenCalled();
        expect(coin.dataset.motion).toBe("rest");
        expect(target.hasAttribute("data-drop")).toBe(false);
      }
    );

    it("restarts the wait when the coin leaves the Kin and returns", async () => {
      const onDrop = vi
        .fn<(key: string, projectId: string) => Promise<boolean>>()
        .mockResolvedValue(true);
      const { coin, target } = await setup(onDrop);
      under = [target];
      await act(async () => press(coin, "pointermove", 70));
      await act(async () => vi.advanceTimersByTime(400));
      under = [];
      await act(async () => press(coin, "pointermove", 200));
      expect(target.hasAttribute("data-drop")).toBe(false);
      under = [target];
      await act(async () => press(coin, "pointermove", 70));
      await act(async () => vi.advanceTimersByTime(400));
      expect(target.getAttribute("data-drop")).toBe("pending");
      await act(async () => press(coin, "pointerup", 70));
      expect(onDrop).not.toHaveBeenCalled();
    });

    it("puts the coin back on the floor when the add does not happen", async () => {
      const onDrop = vi
        .fn<(key: string, projectId: string) => Promise<boolean>>()
        .mockResolvedValue(false);
      const { coin, target } = await setup(onDrop);
      under = [target];
      await act(async () => press(coin, "pointermove", 70));
      await act(async () => vi.advanceTimersByTime(500));
      await act(async () => press(coin, "pointerup", 70));
      expect(onDrop).toHaveBeenCalledTimes(1);
      expect(coin.dataset.motion).toBe("rest");
    });
  });
});
