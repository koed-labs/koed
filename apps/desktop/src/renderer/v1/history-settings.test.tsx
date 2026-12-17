// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopHistoryApi, HistorySnapshot } from "@koed-labs/server";
import type { HistoricalIngestionProgress } from "@koed-labs/shared/historical-ingestion-progress";
import type { KoedServerStatus } from "../../types.js";
import {
  DesktopStatusStore,
  type StatusSnapshot
} from "../services/desktop-commands.js";
import { HistorySettings } from "./HistorySettings.js";

let root: Root,
  mount: HTMLDivElement,
  store: DesktopStatusStore,
  status: StatusSnapshot,
  settings: HistorySnapshot,
  api: DesktopHistoryApi;
const progress: HistoricalIngestionProgress = {
  lifecycle: "running",
  phase: "reading",
  lookbackDays: 30,
  selected: 10,
  completed: 6,
  skipped: 1,
  outcomes: {
    fullyProcessed: 5,
    partiallyImported: 1,
    skipped: 1,
    skipReasons: { historical_capture_policy_excluded: 1 }
  },
  window: { from: "2026-10-01", through: "2026-10-07", page: 2, pages: 3 },
  activity: {
    recordsRead: 25,
    embedded: 7,
    eligible: 8,
    indexing: { indexed: 7, pendingSummaries: 2 }
  },
  updatedAt: null,
  lastErrorCode: null,
  failingSince: null
};
beforeEach(() => {
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
  store = new DesktopStatusStore();
  vi.spyOn(store, "refresh").mockResolvedValue(null);
  vi.spyOn(store, "invalidate").mockImplementation(() => {});
  status = {
    revision: 1,
    busyCommand: null,
    error: null,
    status: {
      generatedAt: new Date().toISOString(),
      codex: { configured: true },
      claudeCode: { configured: true },
      historicalIngestion: {
        codex: progress,
        claude: {
          ...progress,
          phase: "processing",
          lifecycle: "waiting",
          waitReason: "lcm_summary_sign_in_required",
          activity: undefined
        }
      }
    } as unknown as KoedServerStatus
  };
  settings = {
    lookbackDays: null,
    enabled: true,
    readOnlyReason: null,
    runtimeEpoch: "one",
    runtimeState: "running",
    revision: "a".repeat(64)
  };
  api = {
    inspect: vi.fn(async () => ({ snapshot: settings, operation: null })),
    apply: vi.fn(async (choice) => ({
      snapshot: { ...settings, lookbackDays: choice.lookbackDays },
      operation: {
        id: "change",
        state: "complete" as const,
        message: "History settings applied."
      }
    }))
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.useRealTimers();
});
const render = async () => {
  await act(async () =>
    root.render(
      <HistorySettings
        statusStore={store}
        status={status}
        disabled={false}
        api={api}
      />
    )
  );
};
const field = () =>
  mount.querySelector<HTMLInputElement>("input[type=number]")!;
const button = (name: string) =>
  Array.from(mount.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(name)
  )!;
const click = async (name: string) => {
  await act(async () => button(name).click());
};
const type = async (value: string) => {
  await act(async () => {
    const el = field();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
describe("History settings", () => {
  it("shows only connected clients in new-only mode even with saved import progress", async () => {
    settings.lookbackDays = "none";
    status.status!.codex = {
      state: "needs_attention",
      configured: true,
      details: { captureConnected: false }
    };
    status.status!.claudeCode = {
      state: "healthy",
      configured: true,
      details: { captureConnected: true }
    };
    await render();
    expect(button("Codex")).toBeUndefined();
    expect(button("Claude Code").getAttribute("aria-pressed")).toBe("true");
    expect(button("Claude Code").textContent).toContain("New only");
    expect(mount.querySelector('[role="progressbar"]')).toBeNull();
  });
  it("keeps saved import details available when services are stopped", async () => {
    settings.lookbackDays = "none";
    settings.runtimeState = "stopped";
    settings.stoppedProgress = {
      codex: progress,
      claude: progress,
      pi: progress
    };
    status.status = null;
    await render();
    expect(button("Codex").textContent).toContain("Stopped");
    expect(mount.textContent).toContain("7 searchable");
  });

  it("explains a Grok Build timestamp skip in Import status", async () => {
    status.status!.historicalIngestion!["grok-build-cli"] = {
      ...progress,
      outcomes: {
        ...progress.outcomes!,
        skipReasons: { grok_history_invalid_timestamp: 1 }
      }
    };
    await render();
    await click("Grok Build");
    await click("View reasons");
    expect(mount.textContent).toContain(
      "A Grok Build timestamp was missing, unsupported or inconsistent with the Conversation."
    );
  });
  it("shows coordinator outcomes, updates without losing the selection and explains skipped history", async () => {
    await render();
    expect(field().value).toBe("30");
    expect(mount.textContent).toContain("7 searchable");
    expect(mount.textContent).toContain("1 remaining");
    expect(mount.textContent).toContain("Awaiting summaries2");
    expect(mount.textContent).toContain("Partially imported1Skipped1");
    expect(
      mount.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")
    ).toBe("7");
    expect(mount.textContent).toContain("7 of 8 eligible");
    await click("View reasons");
    expect(mount.textContent).toContain(
      "Your capture rules excluded these conversations."
    );
    await act(async () =>
      mount
        .querySelector<HTMLButtonElement>('[aria-label="Next details"]')!
        .click()
    );
    expect(mount.textContent).toContain("Page 2 of 3");
    await click("Claude Code");
    expect(mount.textContent).toContain("Sign in to the AI client");
    expect(mount.textContent).not.toContain("Records read");
    status.status!.historicalIngestion!.claude = {
      ...progress,
      lifecycle: "completed",
      phase: "finished"
    };
    await render();
    expect(mount.textContent).toContain("Finished with gaps");
    expect(button("Claude Code").getAttribute("aria-pressed")).toBe("true");
  });
  it("marks the client searchable while summaries are outstanding and keeps the panel concise", async () => {
    status.status!.historicalIngestion!.codex = {
      ...progress,
      lifecycle: "waiting",
      phase: "processing",
      waitReason: "lcm_summary",
      completed: 8,
      skipped: 0,
      outcomes: undefined,
      activity: {
        ...progress.activity!,
        indexing: { indexed: 10, pendingSummaries: 2 }
      }
    };
    await render();
    expect(button("Codex").textContent).toContain("Searchable");
    const panel = mount.querySelector(".inspection")!;
    expect(panel.textContent).toContain("10 searchable");
    expect(panel.textContent).toContain("Awaiting summaries2");
    expect(panel.textContent).not.toMatch(
      /remaining|Partially imported|Skipped|Codex/
    );
    expect(panel.querySelector(".meter .green")).not.toBeNull();
  });
  it("shows the saved outcome separately when searchable progress cannot be determined", async () => {
    status.status!.historicalIngestion!.codex = {
      ...progress,
      activity: undefined
    };
    await render();
    expect(mount.textContent).toContain("Searchable count unavailable");
    expect(mount.textContent).toContain("Fully processed5");
    expect(mount.querySelector(".meter")).toBeNull();
  });
  it("explains the sidebar counts when the import status help receives keyboard focus", async () => {
    await render();
    const help = mount.querySelector<HTMLButtonElement>(
      '[aria-label="How Koed counts conversations"]'
    )!;
    // Happy DOM does not track keyboard focus for :focus-visible.
    const matches = help.matches.bind(help);
    vi.spyOn(help, "matches").mockImplementation(
      (selector) => selector === ":focus-visible" || matches(selector)
    );
    await act(async () => help.focus());
    const tooltip = document.getElementById(
      help.getAttribute("aria-describedby")!
    );
    expect(tooltip?.getAttribute("role")).toBe("tooltip");
    const text = tooltip?.textContent;
    expect(text).toContain("fully searchable");
    expect(text).toContain("Summaries can finish later");
  });
  it("can stop history while keeping live capture and later widen the range", async () => {
    await render();
    await act(async () =>
      mount
        .querySelector<HTMLButtonElement>(
          '[aria-label="New conversations only"]'
        )!
        .click()
    );
    await click("Apply and restart");
    expect(api.apply).toHaveBeenCalledWith(
      expect.objectContaining({ lookbackDays: "none" })
    );
    expect(field().placeholder).toBe("New only");
    await type("65");
    await click("Apply and restart");
    expect(api.apply).toHaveBeenLastCalledWith(
      expect.objectContaining({ lookbackDays: 65 })
    );
  });
  it("keeps precise edits local until confirmation and refreshes the status after applying", async () => {
    await render();
    await type("45");
    expect(
      mount.querySelector("input[type=range]")?.getAttribute("aria-valuetext")
    ).toBe("45 days");
    await click("Cancel");
    expect(field().value).toBe("30");
    await type("0");
    expect(mount.querySelector("[role=alert]")).toBeTruthy();
    expect(button("Apply and restart")).toBeUndefined();
    await type("45");
    expect(api.apply).not.toHaveBeenCalled();
    await click("Apply and restart");
    expect(api.apply).toHaveBeenCalledWith({
      lookbackDays: 45,
      expectedRuntimeEpoch: settings.runtimeEpoch,
      expectedRevision: settings.revision
    });
    expect(store.invalidate).toHaveBeenCalled();
    expect(field().value).toBe("45");
  });
  it("represents mixed inherited ranges and saves all history without starting stopped services", async () => {
    status.status!.historicalIngestion!.claude!.lookbackDays = "all";
    settings.runtimeState = "stopped";
    await render();
    expect(field().placeholder).toBe("Varies");
    await click("All");
    await click("Save");
    expect(api.apply).toHaveBeenCalledWith({
      lookbackDays: "all",
      expectedRuntimeEpoch: settings.runtimeEpoch,
      expectedRevision: settings.revision
    });
  });
  it("disables environment-managed edits and marks stale progress", async () => {
    settings.readOnlyReason = "Managed by the environment";
    settings.lookbackDays = 7;
    await render();
    expect(field().disabled).toBe(true);
    expect(field().value).toBe("7");
    expect(button("90 days").disabled).toBe(true);
    status.error = "Offline";
    await render();
    expect(mount.textContent).toContain("last update");
  });
  it("refreshes while open and blocks applying a draft against a changed revision", async () => {
    vi.useFakeTimers();
    await render();
    await type("45");
    settings = { ...settings, revision: "b".repeat(64), lookbackDays: 60 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(store.refresh).toHaveBeenCalledTimes(1);
    expect(button("Apply and restart").disabled).toBe(true);
    await click("Cancel");
    expect(field().value).toBe("60");
  });
});
