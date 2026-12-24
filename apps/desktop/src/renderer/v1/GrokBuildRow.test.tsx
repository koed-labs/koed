// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { GrokBuildRow } from "./GrokBuildRow.js";
import { DesktopStatusStore } from "../services/desktop-commands.js";
import { homeStatus } from "./home/home-status.fixture.js";
import { homeClients } from "./home/home-model.js";
import { aiClientHealth } from "./client-health.js";
import { historyCounts } from "./history-counts.js";
import { showHistoryClient } from "./sidebar-history-model.js";
import { historyClients, historyState } from "./history-clients.js";
import type { GrokBuildReport } from "@koed-labs/server";

const report: GrokBuildReport = {
  client: "grok-build",
  ok: true,
  permissions: "",
  installations: (["cli", "desktop"] as const).map((installation) => ({
    installation,
    version: installation === "cli" ? "2.0.21" : "3.35.4",
    connected: installation === "cli",
    configured: installation === "cli",
    installed: true,
    historyEnabled: installation === "cli",
    historyAllowed: true,
    historyLookbackDays: "all",
    historyBefore: undefined,
    historyProgress: undefined,
    historyPending: false,
    profileKind: "default"
  }))
};
function connectedReport(historyEnabled = true): GrokBuildReport {
  return {
    ...report,
    installations: report.installations.map((e) => ({
      ...e,
      configured: true,
      connected: true,
      historyEnabled
    }))
  };
}
it("shows both connected Grok Build installations as one idle client in new-only mode", () => {
  const status = homeStatus({ grokBuild: connectedReport(false) });
  const runtime = {
    enabled: true,
    stopped: false,
    unavailable: false,
    newOnly: true
  };
  const rows = historyClients(status, {
    enabled: true,
    lookbackDays: "none",
    runtimeState: "running",
    runtimeEpoch: "one",
    revision: "a".repeat(64),
    readOnlyReason: null
  }).filter((row) => showHistoryClient(row, status, [], runtime));
  const grok = rows.filter((row) => row.id === "grok-build");
  expect(grok).toHaveLength(1);
  expect(historyState(grok[0]!, runtime)[0]).toBe("idle");
});
it("offers Connect on Home for a second Grok Build installation", () => {
  const status = homeStatus({ grokBuild: report });
  expect(
    homeClients(status).find((client) => client.id === "grok-build")
  ).toMatchObject({
    state: "attention",
    action: "Connect"
  });
});

it("groups connected installations on Home and combines both imports", () => {
  const status = homeStatus({ grokBuild: connectedReport() });
  expect(
    homeClients(status).filter((e) => e.id === "grok-build")
  ).toMatchObject([{ state: "connected" }]);
  const done = {
    lifecycle: "completed" as const,
    selected: 5,
    completed: 5,
    skipped: 1,
    updatedAt: null,
    lastErrorCode: null,
    failingSince: null,
    outcomes: {
      fullyProcessed: 4,
      partiallyImported: 0,
      skipped: 1,
      skipReasons: { no_folder: 1 }
    }
  };
  const running = {
    ...done,
    lifecycle: "running" as const,
    selected: 8,
    completed: 4,
    activity: {
      recordsRead: 20,
      embedded: 12,
      eligible: 20,
      indexing: { indexed: 3, pendingSummaries: 1 }
    },
    outcomes: { ...done.outcomes, fullyProcessed: 3 }
  };
  const rows = (desktop?: typeof done | typeof running) =>
    historyClients(
      {
        ...status,
        historicalIngestion: {
          "grok-build-cli": done,
          ...(desktop ? { "grok-build-desktop": desktop } : {})
        }
      },
      null
    ).filter((e) => e.logo === "grok-build");
  expect(rows()).toMatchObject([
    { progress: { selected: null, phase: "discovering" } }
  ]);
  expect(rows(running)).toMatchObject([
    {
      id: "grok-build",
      name: "Grok Build",
      progress: {
        lifecycle: "running",
        selected: 13,
        outcomes: { skipReasons: { no_folder: 2 } }
      }
    }
  ]);
  const row = rows(running)[0]!;
  const runtime = { enabled: true, stopped: false, unavailable: false };
  expect(showHistoryClient(row, status, [], runtime)).toBe(true);
  expect(historyCounts([row.progress!])).toMatchObject({
    progress: { selected: 13, searchable: 7, remaining: 4, pending: 1 },
    skipped: 2
  });
  expect(rows(done)).toMatchObject([
    { progress: { lifecycle: "completed", selected: 10 } }
  ]);
  const failed = historyClients(
    {
      ...status,
      historicalIngestion: {
        "grok-build-cli": running,
        "grok-build-desktop": { ...done, lifecycle: "failed" }
      }
    },
    null
  ).find((e) => e.id === "grok-build")!;
  expect(historyState(failed, runtime)[1]).toBe("Import failed");
});
function renderRow(report: GrokBuildReport) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
  });
  const store = new DesktopStatusStore();
  const run = vi.spyOn(store, "run").mockResolvedValue(report);
  const refresh = vi.fn();
  act(() =>
    root.render(
      <GrokBuildRow
        report={report}
        health={aiClientHealth("grok-build", homeStatus({ grokBuild: report }))}
        disabled={false}
        portal={{ current: host }}
        statusStore={store}
        refreshModels={refresh}
        onError={vi.fn()}
        onCheck={vi.fn()}
      />
    )
  );
  expect(run).not.toHaveBeenCalled();
  return { host, run, refresh };
}
async function click(host: HTMLElement, label: string) {
  const item = [
    ...host.querySelectorAll<HTMLElement>('button, [role="menuitem"]')
  ].filter(
    (e) => e.getAttribute("aria-label") === label || e.textContent === label
  );
  expect(item).toHaveLength(1);
  await act(async () => item[0]!.click());
}
async function confirm() {
  await act(async () =>
    document
      .querySelector<HTMLElement>('[role="dialog"]')!
      .querySelectorAll("button")[1]!
      .click()
  );
}
it("connects only the missing installation from the shared button", async () => {
  const { host, run, refresh } = renderRow(report);
  expect(host.querySelector(".row-copy small")?.textContent).toBe(
    "CLI 2.0.21 · Desktop 3.35.4"
  );
  await click(host, "Connect Grok Build");
  expect(document.body.textContent).toContain("Use editor chat for Capture");
  expect(document.body.textContent).not.toContain("Cursor");
  expect(run).not.toHaveBeenCalled();
  await confirm();
  expect(run).toHaveBeenCalledWith("setup_grok_build", {
    installation: "desktop",
    operatorConsented: true
  });
  expect(refresh).toHaveBeenCalled();
});

it.each([
  ["Disconnect", "remove_grok_build", true],
  ["Stop import", "disable_grok_build_history", true],
  ["Import history", "enable_grok_build_history", false]
] as const)(
  "offers a single %s for both installations",
  async (label, command, historyEnabled) => {
    const { host, run } = renderRow(connectedReport(historyEnabled));
    await click(host, "Grok Build actions");
    expect(
      [...host.querySelectorAll('[role="menuitem"]')].map(
        (item) => item.textContent
      )
    ).toEqual([
      "Check again",
      historyEnabled ? "Stop import" : "Import history",
      "Disconnect"
    ]);
    await click(host, label);
    expect(document.body.textContent).not.toContain("Cursor");
    expect(run).not.toHaveBeenCalled();
    await confirm();
    expect(run).toHaveBeenCalledExactlyOnceWith(command, {
      installation: "both",
      operatorConsented: true
    });
  }
);
it.each([false, true])(
  "uses a single primary action for both installations (repair=%s)",
  async (connected) => {
    const { host, run } = renderRow({
      ...report,
      installations: report.installations.map((e) => ({
        ...e,
        connected,
        configured: false
      }))
    });
    await click(host, connected ? "Repair Grok Build" : "Connect Grok Build");
    await confirm();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      connected ? "repair_grok_build" : "setup_grok_build",
      { installation: "both", operatorConsented: true }
    );
  }
);
