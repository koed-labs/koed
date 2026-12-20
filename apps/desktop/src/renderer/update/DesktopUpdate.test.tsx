// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DesktopUpdateNotice, DesktopUpdatePanel } from "./DesktopUpdate.js";
import {
  useDesktopUpdate,
  type DesktopUpdateController
} from "./use-desktop-update.js";
import type {
  DesktopUpdateApi,
  DesktopUpdateState
} from "@koed-labs/shared/desktop-update-contract";

const currentState: DesktopUpdateState = {
  installedVersion: "0.10.0",
  status: "current",
  release: null,
  checkedAt: "2026-11-06T00:00:00.000Z"
};

const update = (
  state: DesktopUpdateController["state"]
): DesktopUpdateController => ({
  state,
  error: null,
  busy: false,
  check: async () => undefined,
  open: async () => undefined,
  download: async () => undefined,
  install: async () => undefined
});

const transferApi = {
  downloadUpdate: async () => currentState,
  installUpdate: async () => currentState
};

describe("Desktop update notice", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(async () => act(async () => root.unmount()));

  it("accepts a fresher snapshot instead of rejecting it after an event", async () => {
    let resolveSnapshot!: (state: DesktopUpdateState) => void;
    let publish!: (state: DesktopUpdateState) => void;
    const api: DesktopUpdateApi = {
      ...transferApi,
      getState: () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
      checkForUpdates: async () => current,
      openReleasePage: async () => current,
      subscribe: (listener) => {
        publish = listener;
        return () => undefined;
      }
    };
    let controller!: DesktopUpdateController;
    function Probe() {
      controller = useDesktopUpdate(api);
      return null;
    }
    await act(async () => root.render(<Probe />));
    const current: DesktopUpdateState = {
      installedVersion: "0.10.0",
      status: "current",
      release: null,
      checkedAt: "2026-11-06T00:00:00.000Z"
    };
    const available: DesktopUpdateState = {
      installedVersion: "0.10.0",
      status: "available",
      release: { version: "0.11.0", summary: "New" },
      checkedAt: "2026-11-05T00:00:00.000Z"
    };
    await act(async () => {
      publish(available);
      resolveSnapshot(current);
    });
    expect(controller.state).toEqual(current);
  });
  it("does not let a stale snapshot overwrite a newer event", async () => {
    let resolveSnapshot!: (state: DesktopUpdateState) => void;
    let publish!: (state: DesktopUpdateState) => void;
    const api: DesktopUpdateApi = {
      ...transferApi,
      getState: () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
      checkForUpdates: async () => currentState,
      openReleasePage: async () => currentState,
      subscribe: (listener) => {
        publish = listener;
        return () => undefined;
      }
    };
    let controller!: DesktopUpdateController;
    function Probe() {
      controller = useDesktopUpdate(api);
      return null;
    }
    await act(async () => root.render(<Probe />));
    const newer: DesktopUpdateState = {
      installedVersion: "0.10.0",
      status: "available",
      release: { version: "0.11.0", summary: "New" },
      checkedAt: "2026-11-06T00:00:00.000Z"
    };
    const older: DesktopUpdateState = {
      ...currentState,
      checkedAt: "2026-11-05T00:00:00.000Z"
    };
    await act(async () => {
      publish(newer);
      resolveSnapshot(older);
    });
    expect(controller.state).toEqual(newer);
  });

  it("does not show a stale snapshot failure after a live event", async () => {
    let rejectSnapshot!: (error: Error) => void;
    let publish!: (state: DesktopUpdateState) => void;
    const api: DesktopUpdateApi = {
      ...transferApi,
      getState: () =>
        new Promise((_resolve, reject) => {
          rejectSnapshot = reject;
        }),
      checkForUpdates: async () => currentState,
      openReleasePage: async () => currentState,
      subscribe: (listener) => {
        publish = listener;
        return () => undefined;
      }
    };
    let controller!: DesktopUpdateController;
    function Probe() {
      controller = useDesktopUpdate(api);
      return null;
    }
    await act(async () => root.render(<Probe />));
    await act(async () => publish(currentState));
    await act(async () => rejectSnapshot(new Error("stale failure")));
    expect(controller.error).toBeNull();
    expect(controller.state).toEqual(currentState);
  });

  it("clears a superseded snapshot error when a live update arrives", async () => {
    let rejectSnapshot!: (error: Error) => void;
    let publish!: (state: DesktopUpdateState) => void;
    const api: DesktopUpdateApi = {
      ...transferApi,
      getState: () =>
        new Promise((_resolve, reject) => {
          rejectSnapshot = reject;
        }),
      checkForUpdates: async () => currentState,
      openReleasePage: async () => currentState,
      subscribe: (listener) => {
        publish = listener;
        return () => undefined;
      }
    };
    let controller!: DesktopUpdateController;
    function Probe() {
      controller = useDesktopUpdate(api);
      return null;
    }
    await act(async () => root.render(<Probe />));
    await act(async () => rejectSnapshot(new Error("stale failure")));
    expect(controller.error).toBe("Update status could not be read.");
    await act(async () => publish(currentState));
    expect(controller.error).toBeNull();
  });

  it("shows a sanitized Download failure once and clears it on recovery", async () => {
    const available: DesktopUpdateState = {
      installedVersion: "0.10.0",
      status: "available",
      release: { version: "0.11.0", summary: "New release" },
      checkedAt: "2026-11-06T00:00:00.000Z"
    };
    let rejectOpen!: (error: Error) => void;
    let resolveOpen!: (state: DesktopUpdateState) => void;
    let openCount = 0;
    const api: DesktopUpdateApi = {
      ...transferApi,
      getState: async () => available,
      checkForUpdates: async () => available,
      openReleasePage: () => {
        openCount += 1;
        return new Promise((resolve, reject) => {
          if (openCount === 1) rejectOpen = reject;
          else resolveOpen = resolve;
        });
      },
      subscribe: () => () => undefined
    };
    function PanelProbe() {
      return <DesktopUpdatePanel update={useDesktopUpdate(api)} />;
    }
    await act(async () => root.render(<PanelProbe />));
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")?.click();
    });
    await act(async () => rejectOpen(new Error("secret token in failure")));

    expect(container.textContent).toContain("Koed 0.11.0 is available");
    expect(container.textContent).toContain(
      "The download could not be opened."
    );
    expect(container.textContent).not.toContain("secret token");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")?.click();
    });
    await act(async () => resolveOpen(available));
    expect(container.textContent).not.toContain(
      "The download could not be opened."
    );
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(container.textContent).toContain("Koed 0.11.0 is available");
  });

  it("shows the available version without release notes or install actions", () => {
    const html = renderToStaticMarkup(
      <DesktopUpdatePanel
        update={update({
          installedVersion: "0.10.0",
          status: "available",
          release: {
            version: "0.11.0",
            summary: "Safer setup\nMore reliable."
          },
          checkedAt: null
        })}
      />
    );
    expect(html).toContain("0.10.0");
    expect(html).toContain("0.11.0");
    expect(html).not.toContain("Safer setup");
    expect(html).toContain("Download 0.11.0");
    expect(html).not.toContain("koed stop");
    expect(html).not.toContain("How to update");
    expect((html.match(/role="alert"/g) ?? []).length).toBe(0);
    expect(html).not.toMatch(/<button[^>]*>[^<]*(install|restart)/i);
  });

  it("sanitizes errors and exposes no automatic recovery action", () => {
    const html = renderToStaticMarkup(
      <DesktopUpdatePanel
        update={{
          ...update({
            installedVersion: "0.10.0",
            status: "error",
            release: null,
            checkedAt: null
          }),
          error: "Update status could not be checked."
        }}
      />
    );
    expect(html).toContain("Update status could not be checked.");
    expect(html).not.toContain("secret token");
    expect((html.match(/role="alert"/g) ?? []).length).toBe(1);
  });

  it("shows manual check action for current state", () => {
    const html = renderToStaticMarkup(
      <DesktopUpdatePanel
        update={update({
          installedVersion: "0.10.0",
          status: "current",
          release: null,
          checkedAt: null
        })}
      />
    );
    expect(html).toContain("Up to date");
  });

  it("keeps a manual fallback and distinguishes a failed download from a blocked restart", async () => {
    const available: DesktopUpdateState = {
      ...currentState,
      status: "available",
      release: { version: "0.11.0", summary: "", inApp: true }
    };
    const download = vi.fn(),
      install = vi.fn(),
      open = vi.fn();
    const show = (transfer: NonNullable<DesktopUpdateState["transfer"]>) =>
      act(async () =>
        root.render(
          <DesktopUpdatePanel
            update={{
              ...update({ ...available, transfer }),
              download,
              install,
              open
            }}
          />
        )
      );
    const button = (text: string) =>
      [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === text
      )!;
    await show({
      phase: "failed",
      percent: 0,
      message: "The update could not be verified."
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The update could not be verified."
    );
    await act(async () => button("Retry download").click());
    expect(download).toHaveBeenCalledTimes(1);
    await show({ phase: "ready", percent: 100 });
    expect(container.textContent).toContain("Koed 0.11.0 is ready to install");
    expect(container.querySelector('p[role="status"]')).toBeNull();
    expect(button("Restart to update").disabled).toBe(false);
    await show({
      phase: "blocked",
      percent: 100,
      message: "Finish the active operation and try again."
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Finish the active operation and try again."
    );
    expect(install).not.toHaveBeenCalled();
    await act(async () => button("Restart to update").click());
    expect(install).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    await act(async () => button("Download installer manually").click());
    expect(open).toHaveBeenCalledTimes(1);
    await show({
      phase: "installing",
      percent: 100,
      message: "Waiting for macOS to restart Koed."
    });
    expect(container.textContent).toContain(
      "Waiting for macOS to restart Koed."
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(button("Restarting…").disabled).toBe(true);
    await show({ phase: "restart_required", percent: 100 });
    expect(container.textContent).toContain(
      "The update is staged. Quit Koed, then open it again from Applications."
    );
    expect(button("Restart required").disabled).toBe(true);
    expect(button("Download installer manually")).toBeUndefined();
  });

  it("shows progress once and offers restart only when the download is verified", async () => {
    const install = vi.fn();
    const show = (transfer: NonNullable<DesktopUpdateState["transfer"]>) =>
      act(async () =>
        root.render(
          <DesktopUpdateNotice
            update={{
              ...update({
                ...currentState,
                status: "available",
                release: { version: "1.10.1", summary: "", inApp: true },
                transfer
              }),
              install
            }}
          />
        )
      );
    const percentage = new Intl.NumberFormat(undefined, { style: "percent" });
    for (const percent of [0, 87, 99]) {
      await show({ phase: "downloading", percent });
      const bar = container.querySelector('[role="progressbar"]')!;
      expect(bar.getAttribute("aria-valuenow")).toBe(String(percent));
      const label = bar.querySelector('[data-slot="progress-label"]')!;
      expect(label.textContent).toBe("Koed 1.10.1");
      expect(bar.getAttribute("aria-labelledby")).toBe(label.id);
      expect(container.textContent?.match(/Downloading/gu)).toHaveLength(1);
      const displayed = percentage.format(percent / 100);
      expect(
        bar.querySelector('[data-slot="progress-value"]')?.textContent
      ).toBe(displayed);
      expect(container.textContent?.split(displayed)).toHaveLength(2);
      expect(container.querySelector(".desktop-update-button")).toBeNull();
    }

    await show({ phase: "ready", percent: 100 });
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.textContent).toContain("Koed 1.10.1 is ready to install");
    expect(container.querySelector('p[role="status"]')).toBeNull();
    expect(install).not.toHaveBeenCalled();
    const restart = container.querySelector<HTMLButtonElement>(
      ".desktop-update-button"
    )!;
    expect(restart.textContent?.trim()).toBe("Restart to update");
    await act(async () => restart.click());
    expect(install).toHaveBeenCalledTimes(1);

    await show({
      phase: "blocked",
      percent: 100,
      message: "Finish the active operation and try again."
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Finish the active operation and try again."
    );
  });

  it("shows a dismissible app-wide notice that stays dismissed for that version", async () => {
    const store = new Map<string, string>();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value)
      }
    });
    const available = (version: string) =>
      update({
        installedVersion: "0.10.0",
        status: "available",
        release: { version, summary: "Notes", inApp: true },
        checkedAt: null
      });
    let downloads = 0;
    await act(async () =>
      root.render(
        <DesktopUpdateNotice
          update={{
            ...available("0.11.0"),
            download: async () => {
              downloads += 1;
            }
          }}
        />
      )
    );
    expect(container.textContent).toContain("Koed 0.11.0 is ready");
    expect(container.textContent).not.toContain("Notes");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "Download")
        ?.click()
    );
    expect(downloads).toBe(1);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(".desktop-update-notice-close")
        ?.click()
    );
    expect(container.textContent).toBe("");
    expect(store.get("koed.desktop.update.dismissedVersion")).toBe("0.11.0");

    await act(async () =>
      root.render(<DesktopUpdateNotice update={available("0.12.0")} />)
    );
    expect(container.textContent).toContain("Koed 0.12.0 is ready");
  });

  it("shows no notice when Koed is up to date", () => {
    const html = renderToStaticMarkup(
      <DesktopUpdateNotice update={update(currentState)} />
    );
    expect(html).toBe("");
  });
});
