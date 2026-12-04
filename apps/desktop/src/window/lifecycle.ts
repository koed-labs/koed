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
    event: "show" | "hide" | "closed" | "responsive" | "unresponsive",
    listener: () => void
  ): unknown;
  on(
    event: "close",
    listener: (event: { preventDefault(): void }) => void
  ): unknown;
  webContents: {
    isCrashed(): boolean;
    executeJavaScript(code: string): Promise<unknown>;
  };
}

const retainedRendererTimeoutMs = 5_000;

export const createDesktopWindowRetention = (reopen: () => void) => {
  const unresponsiveWindows = new WeakSet<RetainedDesktopWindow>();
  const isUsable = (window: RetainedDesktopWindow) =>
    !window.isDestroyed() &&
    !window.webContents.isCrashed() &&
    !unresponsiveWindows.has(window);

  return {
    track(window: RetainedDesktopWindow, shouldRetain: () => boolean): void {
      let discarding = false;
      let closedToTray = false;
      let probe: ReturnType<typeof setTimeout> | undefined;
      const cancelProbe = () => {
        clearTimeout(probe);
        probe = undefined;
      };
      window.on("unresponsive", () => unresponsiveWindows.add(window));
      window.on("responsive", () => {
        if (!discarding) unresponsiveWindows.delete(window);
      });
      window.on("hide", cancelProbe);
      window.on("closed", cancelProbe);
      window.on("show", () => {
        if (!closedToTray) return;
        closedToTray = false;
        // A frozen renderer may not be reported until it receives input.
        // Show the cached window first and check responsiveness in parallel.
        const timeout = setTimeout(() => {
          probe = undefined;
          if (!shouldRetain() || window.isDestroyed() || !window.isVisible())
            return;
          unresponsiveWindows.add(window);
          reopen();
        }, retainedRendererTimeoutMs);
        probe = timeout;
        const finish = () => {
          if (probe === timeout) cancelProbe();
        };
        void window.webContents
          .executeJavaScript("void 0")
          .then(finish, finish);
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
    shouldActivate(window: RetainedDesktopWindow | null): boolean {
      return !window || !isUsable(window) || !window.isVisible();
    },
    reusableWindow<T extends RetainedDesktopWindow>(
      window: T | null
    ): T | null {
      if (!window || window.isDestroyed()) return null;
      if (isUsable(window)) return window;
      window.destroy();
      return null;
    }
  };
};

export const createDesktopWindowActivator = (input: {
  beforeOpen?: () => void | Promise<void>;
  createWindow: () => Promise<void>;
  getWindow: () => DesktopWindowHandle | null;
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
  };
};
