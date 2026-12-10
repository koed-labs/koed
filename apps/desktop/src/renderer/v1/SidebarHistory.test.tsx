// @vitest-environment happy-dom
import type { HomeSidebarTourStep } from "./home/HomeSidebarTour.js";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoricalIngestionProgress as Progress } from "@koed-labs/shared/historical-ingestion-progress";
import type { KoedServerStatus } from "../../types.js";
import { homeStatus } from "./home/home-status.fixture.js";
import { SidebarHistory } from "./SidebarHistory.js";

const reading: Progress = {
  lifecycle: "running",
  phase: "reading",
  selected: 10,
  completed: 3,
  skipped: 1,
  updatedAt: null,
  lastErrorCode: null,
  failingSince: null,
  window: { from: "2026-11-17", through: "2026-11-24", page: 1, pages: 2 }
};
const status = (
  codex: Progress = reading,
  overrides: Partial<KoedServerStatus> = {}
) => homeStatus({ historicalIngestion: { codex }, ...overrides });
const admission = (reason: string) =>
  ({
    historicalAdmission: { admitted: false, reason }
  }) as KoedServerStatus["embeddingState"];
let root: Root, container: HTMLDivElement;
const onOpen = vi.fn();
const button = () =>
  container.querySelector<HTMLButtonElement>(".history-trigger")!;
const popup = () =>
  document.querySelector<HTMLElement>(".sidebar-history-popup");
const detail = () => popup()?.querySelector("p")?.textContent;
const click = (el: HTMLElement) => act(async () => el.click());
const render = (value: KoedServerStatus | null, compact = false) =>
  act(async () =>
    root.render(
      <SidebarHistory status={value} compact={compact} onOpen={onOpen} />
    )
  );
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onOpen.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe("Sidebar history", () => {
  it.each([false, true])(
    "follows the history tour and dismisses it from either step (compact: %s)",
    async (compact) => {
      const dismissed = vi.fn();
      function Harness() {
        const [step, setStep] = useState<HomeSidebarTourStep | undefined>(9);
        return (
          <SidebarHistory
            status={status()}
            compact={compact}
            onOpen={onOpen}
            tour={
              step === 9 || step === 10
                ? {
                    step,
                    onStep: setStep,
                    onDismiss: async () => {
                      dismissed();
                      setStep(undefined);
                    }
                  }
                : undefined
            }
          />
        );
      }
      const tip = () => document.querySelector<HTMLElement>("[data-home-tour]");
      const actions = () => [...tip()!.querySelectorAll("button")];
      const action = (label: string) =>
        click(actions().find((b) => b.textContent === label)!);
      await act(async () => root.render(<Harness />));
      expect(button().hasAttribute("data-home-tour-highlight")).toBe(true);
      expect(actions().map((b) => b.textContent)).toEqual([
        "Skip tour",
        "Back"
      ]);
      await click(button());
      expect(tip()?.textContent).toContain("Step 10 of 13");
      expect(actions().map((b) => b.textContent)).toEqual([
        "Skip tour",
        "Back",
        "Next"
      ]);
      expect(popup()).not.toBeNull();
      await action("Back");
      expect(tip()?.textContent).toContain("Step 9 of 13");
      expect(popup()).toBeNull();
      await click(button());
      await click(button());
      expect(tip()?.textContent).toContain("Step 9 of 13");
      if (compact) await click(button());
      await action("Skip tour");
      expect(dismissed).toHaveBeenCalledOnce();
      expect(tip()).toBeNull();
      expect(popup()).toBeNull();
      expect(button().hasAttribute("data-home-tour-highlight")).toBe(false);
      await click(button());
      expect(popup()).not.toBeNull();
      expect(tip()).toBeNull();
      expect(onOpen).not.toHaveBeenCalled();
    }
  );

  it("shows cumulative progress and opens the active client through Show more", async () => {
    await render(status());
    expect(button().textContent).toContain("4 of 10");
    expect(button().textContent).toContain("Nov");
    expect(
      button()
        .querySelector("[stroke-dasharray]")
        ?.getAttribute("stroke-dasharray")
    ).toBe("40 100");
    await click(button());
    expect(detail()).toBe(
      "Koed is importing your earlier conversations. Koed skipped 1 conversation."
    );
    const actions = popup()!.querySelectorAll("button");
    expect(actions).toHaveLength(1);
    expect(actions[0]!.textContent).toBe("Show more");
    await click(actions[0]!);
    expect(onOpen).toHaveBeenCalledWith("codex", button());
    expect(button().getAttribute("aria-expanded")).toBe("false");
  });
  it("keeps different windows separate, excludes disconnected counts and avoids guessing unknown totals", async () => {
    const mixed = status(reading, {
      claudeCode: { state: "healthy", configured: true },
      historicalIngestion: {
        codex: reading,
        claude: {
          ...reading,
          window: {
            ...reading.window!,
            from: "2026-11-10",
            through: "2026-11-17"
          }
        },
        pi: reading
      }
    });
    await render(mixed);
    expect(button().textContent).toContain("8 of 20");
    expect(button().textContent).not.toContain("Nov");
    await click(button());
    expect(detail()).toContain("Koed skipped 2 conversations.");
    expect(popup()?.textContent).toContain("Disconnected");
    await render({
      ...mixed,
      historicalIngestion: {
        codex: reading,
        claude: { ...reading, phase: "discovering", selected: null }
      }
    });
    expect(button().querySelector("circle")).toBeNull();
    expect(button().textContent).not.toContain(" of ");
  });
  it("shows when history is searchable and summaries are pending", async () => {
    await render(
      status({
        ...reading,
        phase: "processing",
        activity: {
          recordsRead: 24,
          embedded: 12,
          eligible: 12,
          indexing: { indexed: 9, pendingSummaries: 6 }
        }
      })
    );
    expect(button().textContent).toContain("Summaries pending");
    expect(button().textContent).toContain("6 awaiting summaries");
    await click(button());
    expect(detail()).toContain("Your imported conversations are searchable.");
  });
  it("holds live priority through brief gaps and clears it immediately on completion or stale status", async () => {
    vi.useFakeTimers();
    const pressure = status(reading, {
      embeddingState: admission("live_projection_pressure")
    });
    const other = status(reading, {
      embeddingState: admission("embedding_service_degraded")
    });
    await render(other);
    expect(button().textContent).toContain("Importing history");
    await render(pressure);
    expect(button().textContent).toContain("Capturing live");
    expect(button().textContent).toContain("4 of 10");
    await render(other);
    expect(button().textContent).toContain("Capturing live");
    await act(async () => vi.advanceTimersByTime(10000));
    expect(button().textContent).toContain("Importing history");
    await render(pressure);
    await render(status({ ...reading, lifecycle: "failed" }));
    expect(button().textContent).toContain("Needs attention");
    await render(pressure);
    await render({
      ...pressure,
      lifecycle: { state: "unavailable", message: "Offline" }
    });
    expect(button().textContent).toContain("Status unavailable");
    await render(pressure);
    await render(
      status(
        {
          ...reading,
          lifecycle: "completed",
          phase: "finished",
          skipped: 0,
          completed: 10
        },
        { embeddingState: pressure.embeddingState }
      )
    );
    expect(button().textContent).toContain("Up to date");
  });
  it("keeps the idle stack and individual rows read-only as clients start and finish", async () => {
    const completed: Progress = {
      ...reading,
      lifecycle: "completed",
      phase: "finished",
      completed: 10,
      skipped: 0,
      window: undefined
    };
    const idle: Progress = { ...completed, lifecycle: "idle" };
    const update = (codex: Progress) =>
      render(
        status(codex, {
          claudeCode: { state: "healthy", configured: true },
          historicalIngestion: { codex, claude: idle }
        })
      );
    await update(completed);
    await click(button());
    const group = () => popup()!.querySelector<HTMLElement>(".history-idle")!;
    expect(group().textContent).toBe("2 Idle");
    expect(
      popup()!.querySelectorAll(
        '.history-provider[data-idle="true"] .history-logo'
      )
    ).toHaveLength(2);
    expect(group().title).toBe("Codex, Claude Code");
    expect(group().hasAttribute("aria-expanded")).toBe(false);
    await click(group());
    expect(popup()!.querySelectorAll("button")).toHaveLength(1);
    expect(
      popup()!.querySelector('.history-provider:not([aria-hidden="true"])')
    ).toBeNull();
    await update(reading);
    expect(group().textContent).toBe("1 Idle");
    expect(
      popup()!.querySelector('.history-provider:not([aria-hidden="true"])')
        ?.textContent
    ).toContain("Codex");
    await click(
      popup()!.querySelector('.history-provider:not([aria-hidden="true"])')!
    );
    expect(onOpen).not.toHaveBeenCalled();
    expect(
      popup()!.querySelector(".history-rows button, .history-rows [tabindex]")
    ).toBeNull();
    await update(completed);
    expect(group().textContent).toBe("2 Idle");
    expect(
      popup()!.querySelector('.history-provider:not([aria-hidden="true"])')
    ).toBeNull();
  });
  it("moves live clients out of Idle and restores waiting history after the live burst", async () => {
    vi.useFakeTimers();
    const finished: Progress = {
      ...reading,
      lifecycle: "completed",
      phase: "finished",
      skipped: 0,
      completed: 10
    };
    const base = status(reading, {
      claudeCode: { state: "healthy", configured: true },
      pi: { state: "healthy", configured: true },
      historicalIngestion: { codex: reading, claude: finished, pi: reading }
    });
    const live = (...liveClients: string[]) => ({
      ...base,
      embeddingState: {
        ...admission("live_projection_pressure"),
        projection: { liveRows: 2, liveClients }
      } as KoedServerStatus["embeddingState"]
    });
    await render(base);
    await click(button());
    const ids = () =>
      Array.from(
        popup()!.querySelectorAll('.history-provider[data-live="true"]'),
        (el) => el.querySelector(".history-copy")?.textContent
      );
    const claudeIcon = popup()!.querySelector(
      '[aria-label^="Claude Code"] .history-logo'
    );
    await render(live("claude"));
    expect(ids()).toEqual(["Claude Code"]);
    expect(detail()).toBe(
      "Koed will resume the import after it saves your new conversations. Koed skipped 2 conversations."
    );
    expect(popup()?.querySelector(".history-idle")?.getAttribute("title")).toBe(
      "Codex, Pi"
    );
    expect(popup()?.querySelector('[data-live="true"] .history-logo')).toBe(
      claudeIcon
    );
    expect(popup()?.querySelector(".history-period")).toBeNull();
    // A nonzero live threshold can allow history to continue in the background.
    await render({
      ...base,
      embeddingState: {
        projection: { liveRows: 1, liveClients: ["claude"] }
      } as KoedServerStatus["embeddingState"]
    });
    expect(button().textContent).not.toContain("History waiting");
    expect(detail()).toBe(
      "Koed is saving new conversations. Koed skipped 2 conversations."
    );
    expect(popup()?.querySelector(".history-idle")?.textContent).toBe("2 Idle");
    await render(live("pi", "codex"));
    expect(ids()).toEqual(["Codex", "Pi"]);
    expect(popup()?.querySelector(".history-idle")?.getAttribute("title")).toBe(
      "Claude Code"
    );
    await render(base);
    expect(ids()).toEqual(["Codex", "Pi"]);
    await act(async () => vi.advanceTimersByTime(10000));
    expect(ids()).toEqual([]);
    expect(popup()?.querySelector(".history-period")).not.toBeNull();
    expect(
      popup()?.querySelector('[aria-label^="Claude Code"] .history-logo')
    ).toBe(claudeIcon);
  });
  it("never guesses a live client, and keeps warnings visible when history yields", async () => {
    const base = status(reading, {
      claudeCode: { state: "healthy", configured: true },
      historicalIngestion: {
        codex: reading,
        claude: { ...reading, lifecycle: "failed" }
      }
    });
    await render({
      ...base,
      embeddingState: {
        ...admission("live_projection_pressure"),
        projection: { liveRows: 1, liveClients: ["codex"] }
      } as KoedServerStatus["embeddingState"]
    });
    await click(button());
    expect(popup()?.querySelector(".history-live")?.textContent).toBe("Live");
    expect(
      popup()
        ?.querySelector('[aria-label^="Claude Code"]')
        ?.hasAttribute("aria-hidden")
    ).toBe(false);
    await render({
      ...base,
      embeddingState: admission("live_projection_pressure")
    });
    expect(popup()?.querySelector(".history-live")).toBeNull();
    await render({
      ...base,
      lifecycle: { state: "unavailable", message: "Offline" }
    });
    expect(popup()?.querySelector(".history-live")).toBeNull();
  });
  it("identifies live work after import finishes and distinguishes Antigravity App from CLI", async () => {
    const base = status(
      { ...reading, lifecycle: "completed", completed: 10, skipped: 0 },
      {
        antigravity: { state: "healthy", configured: true },
        antigravityApp: { state: "healthy", configured: true, detected: true }
      }
    );
    await render({
      ...base,
      embeddingState: {
        projection: { liveRows: 1, liveClients: ["antigravity-app"] }
      } as KoedServerStatus["embeddingState"]
    });
    expect(button().textContent).toContain("Capturing live");
    expect(button().textContent).not.toContain("History waiting");
    await click(button());
    expect(popup()?.querySelector('[data-live="true"]')?.textContent).toContain(
      "Antigravity App"
    );
    await render(base);
    expect(popup()?.querySelector(".history-live")).toBeNull();
  });
  it("keeps finished imports with gaps and disconnected clients outside the idle group", async () => {
    await render(
      status(reading, {
        historicalIngestion: {
          codex: { ...reading, lifecycle: "completed", phase: "finished" },
          claude: { ...reading, lifecycle: "idle" }
        }
      })
    );
    await click(button());
    expect(popup()?.textContent).toContain("Finished with gaps");
    expect(detail()).toBe(
      "Koed skipped some conversations or imported only part of them."
    );
    expect(popup()?.textContent).toContain("Disconnected");
    expect(popup()?.querySelector(".history-idle")).toBeNull();
  });
  it("keeps failures and History settings accessible from the collapsed rail", async () => {
    await render(status({ ...reading, lifecycle: "failed" }), true);
    expect(button().getAttribute("aria-label")).toContain("Needs attention");
    await click(button());
    expect(popup()?.textContent).toContain("Import failed");
    expect(detail()).toBe(
      "Koed could not finish the import. Select Show more for details."
    );
    await click(popup()!.querySelector(".history-more")!);
    expect(onOpen).toHaveBeenCalledWith("codex", button());
  });
  it("hides stale imports in new-only mode and still identifies live capture", async () => {
    vi.stubGlobal("koedDesktop", {
      history: {
        inspect: async () => ({
          snapshot: { enabled: true, lookbackDays: "none" }
        })
      }
    });
    await render(status());
    expect(button().getAttribute("aria-label")).toContain(
      "New conversations only"
    );
    expect(button().textContent).not.toContain("4 of 10");
    await render(
      status(reading, {
        embeddingState: {
          projection: { liveRows: 1, liveClients: ["codex"] }
        } as KoedServerStatus["embeddingState"]
      })
    );
    await click(button());
    expect(popup()?.textContent).toContain("Capturing live");
    expect(popup()?.textContent).toContain("Codex");
    expect(popup()?.textContent).not.toContain("4 / 10");
  });
  it("shows saved counts while stopped and discards them on restart", async () => {
    const inspect = vi.fn(async () => ({
      snapshot: { enabled: true, stoppedProgress: { claude: reading } }
    }));
    vi.stubGlobal("koedDesktop", { history: { inspect } });
    const stopped = homeStatus({
      diagnostic: true,
      lifecycle: { state: "stopped", message: "Stopped", epoch: "one" }
    });
    await render(stopped);
    await render({ ...stopped });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(button().textContent).toContain("Services stopped");
    await click(button());
    expect(popup()?.textContent).toContain("4 / 10");
    await render(status({ ...reading, phase: "discovering", selected: null }));
    expect(button().textContent).toContain("Finding history");
    expect(popup()?.textContent).not.toContain("Claude Code");
  });
  it.each([
    [
      "discovering",
      "inventory_discovery",
      "Koed is looking for earlier conversations."
    ],
    [
      "processing",
      "lcm_summary",
      "Koed is waiting for conversation summaries."
    ],
    ["processing", "downstream_completion", "Koed is finishing the import."],
    [
      "processing",
      "lcm_summary_sign_in_required",
      "Sign in to the AI client that creates your conversation summaries."
    ],
    [
      "reading",
      "capture_policy",
      "Your capture rules prevent Koed from importing these conversations."
    ],
    ["reading", "unrecognized_reason", "Koed is waiting to resume the import."]
  ] as const)(
    "explains %s with reason %s",
    async (phase, waitReason, message) => {
      await render(
        status({
          ...reading,
          lifecycle: "waiting",
          phase,
          waitReason,
          skipped: 0
        })
      );
      await click(button());
      expect(detail()).toBe(message);
      if (phase === "discovering")
        expect(button().textContent).toContain("Finding history");
    }
  );
  it("distinguishes a finished import, an empty range and idle history", async () => {
    const done = {
      ...reading,
      lifecycle: "completed" as const,
      skipped: 0,
      completed: 10
    };
    await render(status(done));
    await click(button());
    expect(detail()).toBe(
      "Koed finished importing conversations from the selected date range."
    );
    await render(status({ ...done, selected: 0, completed: 0 }));
    expect(detail()).toBe("No conversations matched this range.");
    await render(status({ ...done, lifecycle: "idle" }));
    expect(detail()).toBe("No history import is running.");
  });
});
