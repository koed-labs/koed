import { describe, expect, it, vi } from "vitest";
import { takeSupervisorDisconnect } from "./supervisor-disconnect.js";

describe("supervisor disconnect", () => {
  it("does nothing without the private marker", () => {
    const source = {
      env: {},
      platform: "win32" as const,
      connected: true,
      once: vi.fn()
    };
    const stop = vi.fn();
    takeSupervisorDisconnect(source)(stop);
    expect(source.once).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("consumes the marker and registers a disconnect callback", () => {
    const source = {
      env: { KOED_SUPERVISOR_IPC: "1" },
      platform: "win32" as const,
      connected: true,
      once: vi.fn((_event: "disconnect", _listener: () => void) => {})
    };
    const stop = vi.fn();
    const register = takeSupervisorDisconnect(source);
    expect(source.env.KOED_SUPERVISOR_IPC).toBeUndefined();
    register(stop);
    expect(source.once).toHaveBeenCalledWith("disconnect", stop);
    expect(stop).not.toHaveBeenCalled();
    source.once.mock.calls[0]![1]();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("requests shutdown after startup when the parent already disconnected", () => {
    const source = {
      env: { KOED_SUPERVISOR_IPC: "1" },
      platform: "win32" as const,
      connected: true,
      once: vi.fn()
    };
    const stop = vi.fn();
    const register = takeSupervisorDisconnect(source);
    source.connected = false;
    register(stop);
    expect(stop).toHaveBeenCalledOnce();
    expect(source.once).not.toHaveBeenCalled();
  });

  it("does not alter POSIX behavior when the marker is present", () => {
    const source = {
      env: { KOED_SUPERVISOR_IPC: "1" },
      platform: "linux" as const,
      connected: true,
      once: vi.fn()
    };
    const stop = vi.fn();
    takeSupervisorDisconnect(source)(stop);
    expect(source.env.KOED_SUPERVISOR_IPC).toBe("1");
    expect(source.once).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});
