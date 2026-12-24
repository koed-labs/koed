// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Storage } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavigationShell } from "./NavigationShell.js";
import type { NavigationRoute } from "./project-sidebar-model.js";
import type {
  DesktopUpdateApi,
  DesktopUpdateState
} from "@koed-labs/shared/desktop-update-contract";
import { useDesktopUpdate } from "../update/use-desktop-update.js";

let container: HTMLDivElement;
let root: Root;

function renderShell(route: NavigationRoute = { kind: "home" }) {
  return act(async () => {
    root.render(
      <NavigationShell
        projects={[]}
        route={route}
        scopeKey="owner"
        onSelect={() => {}}
        onHome={() => {}}
        onSettings={() => {}}
        onBack={() => {}}
        onForward={() => {}}
        canGoBack={false}
        canGoForward={false}
        onRetry={() => {}}
      >
        Home
      </NavigationShell>
    );
  });
}

function UpdateShell({ api }: { api?: DesktopUpdateApi }) {
  const update = useDesktopUpdate(api);
  return (
    <NavigationShell
      projects={[]}
      route={{ kind: "home" }}
      scopeKey="owner"
      update={update}
      onSelect={() => {}}
      onHome={() => {}}
      onSettings={() => {}}
      onBack={() => {}}
      onForward={() => {}}
      canGoBack={false}
      canGoForward={false}
      onRetry={() => {}}
    >
      Home
    </NavigationShell>
  );
}

function renderUpdateShell(api?: DesktopUpdateApi) {
  return act(async () => root.render(<UpdateShell api={api} />));
}

const resizeHandle = () =>
  container.querySelector<HTMLDivElement>(
    '[role="separator"][aria-orientation="vertical"]'
  );

const layoutWidth = () =>
  container
    .querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!
    .style.getPropertyValue("--sidebar-width");

const setWindowWidth = (width: number) => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width
  });
  window.dispatchEvent(new Event("resize"));
};

const press = (element: HTMLElement, key: string) =>
  act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });

const pointer = (element: HTMLElement, type: string, clientX: number) =>
  act(async () => {
    element.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        button: 0,
        clientX,
        isPrimary: true,
        pointerId: 1,
        pointerType: "mouse"
      })
    );
  });

beforeEach(() => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: new Storage()
  });
  setWindowWidth(1320);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it("focuses the main pane after navigation without taking focus on launch", async () => {
  await renderShell();
  const main = container.querySelector("main")!;
  expect(document.activeElement?.tagName).toBe("BODY");

  await renderShell({ kind: "recall" });
  expect(document.activeElement).toBe(main);
});

describe("Update action in the fixed rail", () => {
  it("survives dismissal and collapse, shows live progress and requires a second click to install", async () => {
    const available: DesktopUpdateState = {
      status: "available",
      checkedAt: null,
      installedVersion: "1.0.0",
      release: { version: "1.1.0", summary: "", inApp: true }
    };
    let publish!: (next: DesktopUpdateState) => void;
    let acknowledge!: (next: DesktopUpdateState) => void;
    const api: DesktopUpdateApi = {
      getState: async () => available,
      checkForUpdates: vi.fn(),
      openReleasePage: vi.fn(),
      downloadUpdate: vi.fn(
        () =>
          new Promise<DesktopUpdateState>((resolve) => {
            acknowledge = resolve;
          })
      ),
      installUpdate: vi.fn(async () => ({
        ...available,
        transfer: { phase: "installing" as const, percent: 100 }
      })),
      subscribe(listener) {
        publish = listener;
        return () => {};
      }
    };
    await renderUpdateShell(api);
    const rail = container.querySelector('[aria-label="Koed navigation"]')!;
    const action = () =>
      rail.querySelector<HTMLButtonElement>(".desktop-update-rail")!;
    expect(action().getAttribute("aria-label")).toBe("Download Koed 1.1.0");
    expect(api.downloadUpdate).not.toHaveBeenCalled();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Dismiss Koed 1.1.0 update notice"]'
        )!
        .click();
      container
        .querySelector<HTMLButtonElement>('[aria-label="Toggle sidebar"]')!
        .click();
    });
    expect(container.querySelector(".desktop-update-notice")).toBeNull();
    expect(resizeHandle()).toBeNull();
    await act(async () => {
      action().click();
      action().click();
    });
    expect(api.downloadUpdate).toHaveBeenCalledTimes(1);
    await act(async () =>
      publish({ ...available, transfer: { phase: "downloading", percent: 42 } })
    );
    // A delayed IPC reply must never erase stream progress.
    await act(async () => acknowledge(available));
    expect(action().getAttribute("aria-label")).toContain("42%");
    expect(
      action()
        .querySelector("circle[pathLength]")
        ?.getAttribute("stroke-dashoffset")
    ).toBe("58");
    await act(async () => action().click());
    expect(api.downloadUpdate).toHaveBeenCalledTimes(1);
    await act(async () =>
      publish({ ...available, transfer: { phase: "ready", percent: 100 } })
    );
    expect(action().getAttribute("aria-label")).toBe(
      "Restart to update Koed 1.1.0"
    );
    expect(action().title).toBe("Restart to update Koed 1.1.0");
    expect(action().getAttribute("aria-description")).toBeNull();
    expect(
      action().parentElement?.querySelector('[role="status"]')?.textContent
    ).toBe("Koed 1.1.0 is ready to install");
    expect(action().querySelector(".desktop-update-ring")).toBeNull();
    expect(action().getAttribute("data-update-phase")).toBe("ready");
    expect(api.installUpdate).not.toHaveBeenCalled();
    await act(async () => action().click());
    expect(api.installUpdate).toHaveBeenCalledTimes(1);
    expect(action().getAttribute("aria-disabled")).toBe("true");
    await act(async () =>
      publish({
        ...available,
        transfer: {
          phase: "installing",
          percent: 100,
          message: "Waiting for macOS."
        }
      })
    );
    expect(action().title).toContain("Waiting for macOS.");
    await act(async () =>
      publish({
        ...available,
        transfer: { phase: "restart_required", percent: 100 }
      })
    );
    expect(action().getAttribute("aria-description")).toContain("Quit Koed");
    expect(action().getAttribute("aria-disabled")).toBe("true");
    await act(async () => action().click());
    expect(api.installUpdate).toHaveBeenCalledTimes(1);
    expect(api.openReleasePage).not.toHaveBeenCalled();
    expect(api.checkForUpdates).not.toHaveBeenCalled();
    await act(async () =>
      publish({ ...available, status: "current", release: null })
    );
    expect(action()).toBeNull();
    await act(async () =>
      publish({ ...available, release: { version: "1.2.0", summary: "" } })
    );
    expect(action()).toBeNull();
    expect(
      rail.querySelector('[aria-label="Settings"] .desktop-update-dot')
    ).not.toBeNull();
  });
});

describe("Projects and Anchors sidebar resizing", () => {
  it("captures the pointer, previews the width and restores the finished width after collapse and remount", async () => {
    await renderShell();
    const handle = resizeHandle()!;
    expect(document.getElementById(handle.getAttribute("aria-controls")!)).toBe(
      container.querySelector('[aria-label="Projects and Anchors"]')
    );
    expect(layoutWidth()).toBe("280px");
    handle.setPointerCapture = vi.fn();
    await pointer(handle, "pointerdown", 340);
    expect(handle.setPointerCapture).toHaveBeenCalledWith(1);
    await pointer(handle, "pointermove", 460);
    expect(layoutWidth()).toBe("400px");
    expect(handle.getAttribute("aria-valuenow")).toBe("400");
    await pointer(handle, "pointerup", 460);

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle sidebar"]'
    )!;
    await act(async () => toggle.click());
    expect(resizeHandle()).toBeNull();
    await act(async () => toggle.click());
    expect(resizeHandle()?.getAttribute("aria-valuenow")).toBe("400");

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderShell();
    expect(layoutWidth()).toBe("400px");
  });

  it("uses the keyboard and clamps to the available space without losing the preference", async () => {
    await renderShell();
    const handle = resizeHandle()!;
    expect(handle.tabIndex).toBe(0);
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    await press(handle, "ArrowRight");
    expect(layoutWidth()).toBe("296px");
    await press(handle, "ArrowLeft");
    expect(layoutWidth()).toBe("280px");
    await press(handle, "Home");
    expect(handle.getAttribute("aria-valuenow")).toBe("220");
    await press(handle, "End");
    expect(layoutWidth()).toBe("520px");

    await act(async () => setWindowWidth(960));
    expect(handle.getAttribute("aria-valuemax")).toBe("420");
    expect(layoutWidth()).toBe("420px");
    await press(handle, "ArrowRight");
    await act(async () => setWindowWidth(1320));
    expect(layoutWidth()).toBe("520px");
  });

  it("discards a drag canceled before release", async () => {
    window.localStorage.setItem("koed:sidebar-width", "350");
    await renderShell();
    const handle = resizeHandle()!;
    handle.setPointerCapture = vi.fn();
    await pointer(handle, "pointerdown", 410);
    await pointer(handle, "pointermove", 300);
    expect(layoutWidth()).toBe("240px");
    await pointer(handle, "pointercancel", 300);
    expect(layoutWidth()).toBe("350px");
    expect(window.localStorage.getItem("koed:sidebar-width")).toBe("350");
  });

  it("keeps the narrow sidebar Sheet free of width controls", async () => {
    setWindowWidth(900);
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      const result = matchMedia(query);
      if (query === "(max-width: 959px)") {
        Object.defineProperty(result, "matches", { value: true });
      }
      return result;
    });
    await renderShell();
    const open = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation"]'
    )!;
    await act(async () => open.click());
    expect(document.querySelector('[data-mobile="true"]')).not.toBeNull();
    expect(
      document.querySelector('[role="separator"][aria-orientation="vertical"]')
    ).toBeNull();
  });
});
