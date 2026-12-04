export const shouldQuitAfterAllWindowsClosed = (
  platform: NodeJS.Platform
): boolean => {
  void platform;
  return false;
};

export interface DesktopActivationOutcome {
  backgroundLaunchPending: false;
  openWindow: boolean;
}

export const consumeDesktopActivation = (
  backgroundLaunchPending: boolean
): DesktopActivationOutcome => ({
  backgroundLaunchPending: false,
  openWindow: !backgroundLaunchPending
});

export interface DesktopWindowHandle {
  focus(): void;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
}

interface RetainedDesktopWindow {
  destroy(): void;
  hide(): void;
  isDestroyed(): boolean;
  isVisible(): boolean;
  on(
    event: "hide" | "closed" | "responsive" | "unresponsive",
    listener: () => void
  ): unknown;
  on(
    event: "close",
    listener: (event: { preventDefault(): void }) => void
  ): unknown;
  webContents: { isCrashed(): boolean };
}

const retainedRendererTimeoutMs = 5_000;

export const createDesktopWindowRetention = <
  Window extends RetainedDesktopWindow
>(
  reopen: () => void,
  probeRenderer: (
    window: Window,
    signal: AbortSignal,
    acknowledge: () => void
  ) => void
) => {
  const unresponsiveWindows = new WeakSet<Window>();
  const onReuse = new WeakMap<Window, () => void>();
  const isUsable = (window: Window) =>
    !window.isDestroyed() &&
    !window.webContents.isCrashed() &&
    !unresponsiveWindows.has(window);

  return {
    track(window: Window, shouldRetain: () => boolean): void {
      let discarding = false;
      let closedToTray = false;
      let probe: AbortController | undefined;
      const cancelProbe = () => {
        probe?.abort();
        probe = undefined;
      };
      window.on("unresponsive", () => unresponsiveWindows.add(window));
      window.on("responsive", () => {
        if (!discarding) unresponsiveWindows.delete(window);
      });
      window.on("hide", cancelProbe);
      window.on("closed", cancelProbe);
      onReuse.set(window, () => {
        if (!closedToTray) return;
        closedToTray = false;
        const check = new AbortController();
        probe = check;
        const timeout = setTimeout(() => {
          cancelProbe();
          if (!shouldRetain() || window.isDestroyed() || !window.isVisible())
            return;
          unresponsiveWindows.add(window);
          reopen();
        }, retainedRendererTimeoutMs);
        check.signal.addEventListener("abort", () => clearTimeout(timeout), {
          once: true
        });
        probeRenderer(window, check.signal, () => {
          if (probe === check) cancelProbe();
        });
      });
      window.on("close", (event) => {
        if (!shouldRetain() || window.webContents.isCrashed()) return;
        event.preventDefault();
        if (isUsable(window)) {
          closedToTray = true;
          window.hide();
        } else {
          if (discarding) return;
          discarding = true;
          // Discard the frozen renderer after the native close handler returns.
          setImmediate(() => {
            if (!window.isDestroyed()) window.destroy();
          });
        }
      });
    },
    didReuse(window: Window): void {
      onReuse.get(window)?.();
    },
    shouldActivate(window: Window | null): boolean {
      return !window || !isUsable(window) || !window.isVisible();
    },
    reusableWindow(window: Window | null): Window | null {
      if (!window || window.isDestroyed()) return null;
      if (isUsable(window)) return window;
      window.destroy();
      return null;
    }
  };
};

export const createDesktopWindowActivator = <
  Window extends DesktopWindowHandle
>(input: {
  beforeOpen?: () => void | Promise<void>;
  createWindow: () => Promise<void>;
  getWindow: () => Window | null;
  didReuse?: (window: Window) => void;
  waitForBootstrap: () => Promise<void>;
}): (() => Promise<void>) => {
  let windowCreation: Promise<void> | null = null;

  return async (): Promise<void> => {
    await input.waitForBootstrap();
    if (input.beforeOpen) await input.beforeOpen();

    const window = input.getWindow();
    if (!window || window.isDestroyed()) {
      if (!windowCreation) {
        const currentCreation = Promise.resolve()
          .then(input.createWindow)
          .finally(() => {
            if (windowCreation === currentCreation) windowCreation = null;
          });
        windowCreation = currentCreation;
      }
      await windowCreation;
      return;
    }

    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    input.didReuse?.(window);
  };
};
