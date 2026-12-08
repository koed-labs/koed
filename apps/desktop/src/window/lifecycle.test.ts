import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import {
  consumeDesktopActivation,
  createDesktopWindowActivator,
  createDesktopWindowRetention,
  shouldQuitAfterAllWindowsClosed,
  type DesktopWindowHandle
} from "./lifecycle.js";

function retainedWindow() {
  let visible = true;
  let destroyed = false;
  const events = new EventEmitter();
  return Object.assign(events, {
    webContents: { isCrashed: vi.fn(() => false) },
    isVisible: () => visible,
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    destroy: vi.fn(() => {
      destroyed = true;
      events.emit("closed");
    }),
    hide: vi.fn(() => {
      visible = false;
      events.emit("hide");
    }),
    show: vi.fn(() => {
      visible = true;
    }),
    focus: vi.fn(),
    restore: vi.fn()
  });
}

describe("Desktop window lifecycle", () => {
  it("keeps the app running on Linux so the tray can reopen the window", () => {
    expect(shouldQuitAfterAllWindowsClosed("linux")).toBe(false);
  });

  it("keeps the existing macOS window lifecycle", () => {
    expect(shouldQuitAfterAllWindowsClosed("darwin")).toBe(false);
  });

  it("keeps the app running on Windows so the tray can reopen the window", () => {
    expect(shouldQuitAfterAllWindowsClosed("win32")).toBe(false);
  });

  it("suppresses only the initial macOS background activation", () => {
    const initial = consumeDesktopActivation(true);
    expect(initial).toEqual({
      backgroundLaunchPending: false,
      openWindow: false
    });

    expect(consumeDesktopActivation(initial.backgroundLaunchPending)).toEqual({
      backgroundLaunchPending: false,
      openWindow: true
    });
  });

  it("waits for bootstrap before creating a window", async () => {
    let finishBootstrap!: () => void;
    const bootstrap = new Promise<void>((resolve) => {
      finishBootstrap = resolve;
    });
    const createWindow = vi.fn(async () => undefined);
    const activate = createDesktopWindowActivator({
      createWindow,
      getWindow: () => null,
      waitForBootstrap: () => bootstrap
    });

    const activation = activate();
    await Promise.resolve();
    expect(createWindow).not.toHaveBeenCalled();

    finishBootstrap();
    await activation;
    expect(createWindow).toHaveBeenCalledOnce();
  });

  it("coalesces concurrent window creation", async () => {
    let finishCreation!: () => void;
    const creation = new Promise<void>((resolve) => {
      finishCreation = resolve;
    });
    const createWindow = vi.fn(() => creation);
    const activate = createDesktopWindowActivator({
      createWindow,
      getWindow: () => null,
      waitForBootstrap: async () => undefined
    });

    const firstActivation = activate();
    const secondActivation = activate();
    await Promise.resolve();
    await Promise.resolve();
    expect(createWindow).toHaveBeenCalledOnce();

    finishCreation();
    await Promise.all([firstActivation, secondActivation]);
  });

  it("restores and focuses an existing window", async () => {
    const window: DesktopWindowHandle = {
      focus: vi.fn(),
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(),
      show: vi.fn()
    };
    const createWindow = vi.fn(async () => undefined);
    const activate = createDesktopWindowActivator({
      createWindow,
      getWindow: () => window,
      waitForBootstrap: async () => undefined
    });

    await activate();

    expect(createWindow).not.toHaveBeenCalled();
    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
  });

  it("restores app-level visibility before opening a window", async () => {
    const order: string[] = [];
    const activate = createDesktopWindowActivator({
      beforeOpen: () => {
        order.push("app");
      },
      createWindow: async () => {
        order.push("window");
      },
      getWindow: () => null,
      waitForBootstrap: async () => undefined
    });

    await activate();

    expect(order).toEqual(["app", "window"]);
  });

  it("destroys a frozen window on close and creates a fresh one on reopen", async () => {
    const retention = createDesktopWindowRetention(vi.fn(), vi.fn());
    const window = retainedWindow();
    retention.track(window, () => true);
    window.emit("unresponsive");

    const preventDefault = vi.fn();
    window.emit("close", { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(window.hide).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(window.destroy).toHaveBeenCalledOnce();

    const createWindow = vi.fn(async () => undefined);
    await createDesktopWindowActivator({
      createWindow,
      getWindow: () => retention.reusableWindow(window),
      waitForBootstrap: async () => undefined
    })();
    expect(createWindow).toHaveBeenCalledOnce();
    expect(window.show).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "reuses a hidden window only if it recovered before tray reopen (%s)",
    async (recovered) => {
      const retention = createDesktopWindowRetention(vi.fn(), vi.fn());
      const window = retainedWindow();
      retention.track(window, () => true);
      window.emit("close", { preventDefault: vi.fn() });
      expect(window.hide).toHaveBeenCalledOnce();
      window.emit("unresponsive");
      if (recovered) window.emit("responsive");

      const createWindow = vi.fn(async () => undefined);
      await createDesktopWindowActivator({
        createWindow,
        getWindow: () => retention.reusableWindow(window),
        waitForBootstrap: async () => undefined
      })();

      expect(window.show).toHaveBeenCalledTimes(recovered ? 1 : 0);
      expect(window.destroy).toHaveBeenCalledTimes(recovered ? 0 : 1);
      expect(createWindow).toHaveBeenCalledTimes(recovered ? 0 : 1);
    }
  );

  it.each([
    {
      scenario: "responsive while loading",
      responds: true,
      closeAgain: false,
      replaced: 0
    },
    { scenario: "frozen", responds: false, closeAgain: false, replaced: 1 },
    { scenario: "closed again", responds: false, closeAgain: true, replaced: 0 }
  ])(
    "checks the retained window on reopen without a show event ($scenario)",
    async ({ responds, closeAgain, replaced }) => {
      vi.useFakeTimers();
      try {
        const window = retainedWindow();
        const probe = vi.fn(
          (
            _window: typeof window,
            _signal: AbortSignal,
            acknowledge: () => void
          ) => {
            if (responds) acknowledge();
          }
        );
        const createWindow = vi.fn(async () => undefined);
        const retention = createDesktopWindowRetention(
          () => void activate(),
          probe
        );
        const activate = createDesktopWindowActivator({
          createWindow,
          getWindow: () => retention.reusableWindow(window),
          didReuse: retention.didReuse,
          waitForBootstrap: async () => undefined
        });
        retention.track(window, () => true);
        window.emit("close", { preventDefault: vi.fn() });
        expect(probe).not.toHaveBeenCalled();

        await activate();
        expect(window.isVisible()).toBe(true);
        expect(probe).toHaveBeenCalledOnce();
        expect(createWindow).not.toHaveBeenCalled();

        if (closeAgain) window.emit("close", { preventDefault: vi.fn() });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(probe.mock.calls[0]![1].aborted).toBe(true);
        expect(window.destroy).toHaveBeenCalledTimes(replaced);
        expect(createWindow).toHaveBeenCalledTimes(replaced);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("recovers from the Dock when a crashed window is still visible", async () => {
    const retention = createDesktopWindowRetention(vi.fn(), vi.fn());
    const window = retainedWindow();
    retention.track(window, () => true);
    expect(retention.shouldActivate(window)).toBe(false);
    window.webContents.isCrashed.mockReturnValue(true);

    const createWindow = vi.fn(async () => undefined);
    const activate = createDesktopWindowActivator({
      createWindow,
      getWindow: () => retention.reusableWindow(window),
      waitForBootstrap: async () => undefined
    });
    expect(window.isVisible()).toBe(true);
    if (retention.shouldActivate(window)) await activate();

    expect(window.destroy).toHaveBeenCalledOnce();
    expect(window.show).not.toHaveBeenCalled();
    expect(createWindow).toHaveBeenCalledOnce();
  });
});
