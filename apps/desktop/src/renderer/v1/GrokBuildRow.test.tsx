// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { GrokBuildRow } from "./GrokBuildRow.js";
import { DesktopStatusStore } from "../services/desktop-commands.js";
import { homeStatus } from "./home/home-status.fixture.js";
import { homeClients } from "./home/home-model.js";
import { aiClientHealth } from "./client-health.js";
import { historyClients } from "./history-clients.js";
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
it("groups connected installations on Home and separates their imports", () => {
  const status = homeStatus({
    grokBuild: {
      ...report,
      installations: report.installations.map((e) => ({
        ...e,
        configured: true,
        connected: true,
        historyEnabled: true
      }))
    }
  });
  expect(
    homeClients(status).filter((e) => e.id === "grok-build")
  ).toMatchObject([{ state: "connected" }]);
  expect(
    historyClients(status)
      .filter((e) => e.logo === "grok-build")
      .map((e) => e.name)
  ).toEqual(["Grok Build CLI", "Grok Build Desktop"]);
});
it("explains Cursor history before connecting only Desktop", async () => {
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
  expect(host.textContent).toContain("CLI 2.0.21");
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Connect Grok Build Desktop"]'
      )!
      .click()
  );
  expect(document.body.textContent).toContain("compatible Cursor");
  expect(run).not.toHaveBeenCalled();
  await act(async () =>
    document
      .querySelector<HTMLElement>('[role="dialog"]')!
      .querySelectorAll("button")[1]!
      .click()
  );
  expect(run).toHaveBeenCalledWith("setup_grok_build", {
    installation: "desktop",
    operatorConsented: true
  });
  expect(refresh).toHaveBeenCalled();
});
