import { describe, expect, it, vi } from "vitest";
import {
  createKinHandoff,
  resolveKinPlacement
} from "./floating-kin-placement.js";

describe("Chief of Staff placement", () => {
  const windowState = (visible: boolean, minimized: boolean) => ({
    isVisible: () => visible,
    isMinimized: () => minimized
  });

  it("keeps the Kin in the rail when another app takes focus", () => {
    const mainWindow = { ...windowState(true, false), isFocused: () => false };
    expect(resolveKinPlacement({ floatingEnabled: true, mainWindow })).toBe(
      "sidebar"
    );
  });

  it.each([
    ["shown", windowState(true, false), "sidebar"],
    ["minimised", windowState(true, true), "desktop"],
    ["hidden", windowState(false, false), "desktop"],
    ["closed", null, "desktop"]
  ] as const)(
    "uses the correct placement with the window %s",
    (_, mainWindow, placement) => {
      expect(resolveKinPlacement({ floatingEnabled: true, mainWindow })).toBe(
        placement
      );
      expect(resolveKinPlacement({ floatingEnabled: false, mainWindow })).toBe(
        "sidebar"
      );
    }
  );

  it("waits for the current renderer exit rather than counting from the placement change", () => {
    vi.useFakeTimers();
    try {
      const hide = vi.fn();
      const handoff = createKinHandoff({ show: vi.fn(), hide, slide: vi.fn() });
      handoff.setVisible(true, 0);
      handoff.setVisible(false, 1);
      vi.advanceTimersByTime(400);
      expect(hide).not.toHaveBeenCalled();
      handoff.completeExit(0);
      expect(hide).not.toHaveBeenCalled();
      handoff.completeExit(1);
      expect(hide).toHaveBeenCalledOnce();
      vi.runAllTimers();
      expect(hide).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides immediately when reduced motion is enabled", () => {
    const hide = vi.fn();
    const handoff = createKinHandoff({
      show: vi.fn(),
      hide,
      slide: vi.fn(),
      reducedMotion: () => true
    });
    handoff.setVisible(true, 0);
    handoff.setVisible(false, 1);
    expect(hide).toHaveBeenCalledOnce();
  });

  it("cancels a delayed hide when the overlay is needed again", () => {
    const show = vi.fn();
    const hide = vi.fn();
    const slide = vi.fn();
    vi.useFakeTimers();
    try {
      const handoff = createKinHandoff({ show, hide, slide });
      handoff.setVisible(true, 0);
      handoff.setVisible(false, 1);
      expect(slide).toHaveBeenLastCalledWith(false);
      expect(hide).not.toHaveBeenCalled();
      handoff.setVisible(true, 2);
      handoff.completeExit(1);
      vi.runAllTimers();
      expect(hide).not.toHaveBeenCalled();
      expect(show).toHaveBeenCalledTimes(2);
      handoff.setVisible(false, 3);
      handoff.completeExit(1);
      expect(hide).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(hide).toHaveBeenCalledOnce();
      handoff.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
