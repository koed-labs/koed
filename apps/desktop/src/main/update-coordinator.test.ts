import { describe, expect, it, vi } from "vitest";
import type { DesktopUpdateState } from "@koed-labs/shared/desktop-update-contract";
import { createUpdateCoordinator } from "./update-coordinator.js";
import {
  MacUpdatePendingError,
  MacUpdateStagedError
} from "./mac-update-transport.js";
import { UpdatePreparationError } from "../koed-server/update-preparation.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const downloaded = deferred();
  const prepared = deferred();
  let asset = {
    version: "2.0.0",
    url: "https://example.invalid/fixture.zip",
    sha256: "a".repeat(64),
    size: 42
  };
  const state = (): DesktopUpdateState => ({
    status: "available",
    release: { version: asset.version, summary: "", inApp: true },
    installedVersion: "1.0.0",
    checkedAt: null
  });
  let broadcast = (_s: DesktopUpdateState) => {};
  const discovery = {
    current: state,
    asset: (): typeof asset | null => asset,
    check: vi.fn(async () => state()),
    start: vi.fn(),
    dispose: vi.fn(),
    subscribe: (fn: typeof broadcast) => {
      broadcast = fn;
      return vi.fn();
    }
  };
  const download = vi.fn(
    (
      _asset: typeof asset,
      _notify: (n: number) => void,
      _signal: AbortSignal
    ) => downloaded.promise
  );
  const transport = {
    download,
    install: vi.fn(
      async (
        _asset: typeof asset,
        _signal: AbortSignal,
        _armed: () => void
      ) => {}
    ),
    dispose: vi.fn(async () => {})
  };
  const prepare = vi.fn(() => prepared.promise);
  const release = vi.fn();
  const api = createUpdateCoordinator({
    discovery,
    transport,
    prepare,
    release,
    preparationMessage: () => "Stop the CLI and retry."
  });
  return {
    api,
    transport,
    downloaded,
    prepared,
    prepare,
    release,
    outage: () => {
      discovery.asset = () => null;
      broadcast({ ...state(), status: "error", release: null });
    },
    replace: () => {
      discovery.asset = () => asset;
      asset = { ...asset, sha256: "b".repeat(64) };
      broadcast(state());
    }
  };
}

async function readyFixture() {
  const f = fixture();
  f.api.download();
  f.downloaded.resolve();
  await f.downloaded.promise;
  expect(f.api.current().transfer?.phase).toBe("ready");
  return f;
}

describe("user-controlled Desktop update", () => {
  it.each(["success", "failure"])(
    "locks installation through prepare %s and drops the superseded ZIP",
    async (outcome) => {
      const f = await readyFixture();
      f.api.install();
      f.replace();
      f.api.download();
      await f.downloaded.promise;
      f.api.install();
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(f.transport.download).toHaveBeenCalledOnce();
      if (outcome === "success") f.prepared.resolve();
      else f.prepared.reject(new Error("blocked"));
      await vi.waitFor(() => expect(f.api.current().transfer).toBeUndefined());
      expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
      f.api.install();
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(f.transport.install).not.toHaveBeenCalled();
      f.api.download();
      expect(f.transport.download.mock.calls[1]![0].sha256).toBe(
        "b".repeat(64)
      );
    }
  );
  it("does not restore a stale retry when discovery replaces the ZIP during release", async () => {
    const f = await readyFixture();
    const released = deferred();
    f.release.mockReturnValueOnce(released.promise);
    f.api.install();
    f.prepared.reject(new Error("blocked"));
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce());
    f.replace();
    f.api.download();
    expect(f.transport.download).toHaveBeenCalledOnce();
    released.resolve();
    await released.promise;
    expect(f.api.current().transfer).toBeUndefined();
    f.api.install();
    expect(f.prepare).toHaveBeenCalledOnce();
  });
  it("keeps the recovery warning when superseded preparation already failed to restore", async () => {
    const f = await readyFixture();
    f.api.install();
    f.replace();
    f.prepared.reject(new UpdatePreparationError("restore"));
    await vi.waitFor(() =>
      expect(f.release).toHaveBeenCalledExactlyOnceWith(false)
    );
    expect(f.api.current().transfer).toMatchObject({
      phase: "restart_required",
      message: expect.stringContaining("could not restore local services")
    });
  });
  it("requires restart when restoring services fails after supersession", async () => {
    const f = await readyFixture();
    f.release.mockRejectedValueOnce(new Error("restore failed"));
    f.api.install();
    f.replace();
    f.prepared.resolve();
    await vi.waitFor(() =>
      expect(f.api.current().transfer).toMatchObject({
        phase: "restart_required",
        message: expect.stringContaining("could not restore local services")
      })
    );
    expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.transport.download.mock.calls[0]![2].aborted).toBe(true);
    f.replace();
    f.api.install();
    f.api.download();
    expect(f.api.current().transfer?.phase).toBe("restart_required");
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.transport.install).not.toHaveBeenCalled();
    expect(f.transport.download).toHaveBeenCalledOnce();
  });
  it("cancels superseded last-mile verification before native ownership", async () => {
    const f = await readyFixture();
    f.transport.install.mockImplementationOnce(async (_, signal) => {
      f.replace();
      signal.throwIfAborted();
    });
    f.api.install();
    f.prepared.resolve();
    await vi.waitFor(() =>
      expect(f.release).toHaveBeenCalledExactlyOnceWith(false)
    );
    expect(f.api.current().transfer).toBeUndefined();
  });
  it("keeps the pin during an outage and ignores replacements after native arming", async () => {
    const f = await readyFixture();
    f.transport.install.mockImplementationOnce(async (_, __, armed) => armed());
    f.api.install();
    f.outage();
    f.prepared.resolve();
    await vi.waitFor(() => expect(f.transport.install).toHaveBeenCalledOnce());
    f.replace();
    expect(f.transport.install.mock.calls[0]![1].aborted).toBe(false);
    expect(f.api.current().transfer?.phase).toBe("installing");
    expect(f.release).not.toHaveBeenCalled();
  });
  it("requires two separate clicks; progress is monotonic and readiness requires verification", async () => {
    const f = fixture();
    f.api.install();
    expect(f.transport.download).not.toHaveBeenCalled();
    f.api.download();
    f.api.download();
    f.api.install();
    expect(f.transport.download).toHaveBeenCalledOnce();
    const progress = f.transport.download.mock.calls[0]![1];
    progress(67);
    progress(10);
    expect(f.api.current().transfer).toEqual({
      phase: "downloading",
      percent: 67
    });
    progress(100);
    expect(f.api.current().transfer?.percent).toBe(99);
    f.downloaded.resolve();
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("ready")
    );
    expect(f.prepare).not.toHaveBeenCalled();
    f.api.install();
    f.api.install();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.transport.install).not.toHaveBeenCalled();
    f.prepared.resolve();
    await vi.waitFor(() => expect(f.transport.install).toHaveBeenCalledOnce());
  });
  it("can retry a refused shutdown without downloading again", async () => {
    const f = fixture();
    f.api.download();
    f.downloaded.resolve();
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("ready")
    );
    f.api.install();
    f.prepared.reject(new Error("sensitive diagnostic"));
    await vi.waitFor(() =>
      expect(f.api.current().transfer).toEqual({
        phase: "blocked",
        percent: 100,
        message: "Stop the CLI and retry."
      })
    );
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.transport.install).not.toHaveBeenCalled();
    f.prepare.mockResolvedValueOnce(undefined);
    f.api.install();
    await vi.waitFor(() => expect(f.transport.install).toHaveBeenCalledOnce());
    expect(f.transport.download).toHaveBeenCalledOnce();
  });
  it("does not install after a failed download or expose raw provider errors", async () => {
    const f = fixture();
    f.api.download();
    f.downloaded.reject(new Error("sensitive diagnostic"));
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("failed")
    );
    expect(f.api.current().transfer?.message).not.toContain("sensitive");
    f.api.install();
    expect(f.prepare).not.toHaveBeenCalled();
    f.transport.download.mockResolvedValueOnce(undefined);
    f.api.download();
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("ready")
    );
  });
  it("drops stale progress and results after a replacement or normal quit", async () => {
    for (const mode of ["replace", "quit"]) {
      const f = fixture();
      f.api.download();
      const [, notify, signal] = f.transport.download.mock.calls[0]!;
      if (mode === "replace") f.replace();
      else f.api.dispose();
      expect(signal.aborted).toBe(true);
      notify(50);
      f.downloaded.resolve();
      await f.downloaded.promise;
      expect(f.api.current().transfer).toBeUndefined();
      f.api.install();
      expect(f.transport.install).not.toHaveBeenCalled();
    }
  });
  it("releases the shutdown fence and reports a failed native handoff", async () => {
    const f = fixture();
    f.transport.install.mockRejectedValueOnce(
      new Error("sensitive diagnostic")
    );
    f.api.download();
    f.downloaded.resolve();
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("ready")
    );
    f.api.install();
    f.prepared.resolve();
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("failed")
    );
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.api.current().transfer?.message).not.toContain("sensitive");
  });
  it.each([
    [new MacUpdateStagedError(), /staged/],
    [new MacUpdatePendingError(), /Restart your Mac/]
  ] as const)(
    "keeps services fenced after %s",
    async (nativeError, message) => {
      const f = fixture();
      f.transport.install.mockRejectedValueOnce(nativeError);
      f.api.download();
      f.downloaded.resolve();
      await vi.waitFor(() =>
        expect(f.api.current().transfer?.phase).toBe("ready")
      );
      f.api.install();
      f.prepared.resolve();
      await vi.waitFor(() =>
        expect(f.api.current().transfer?.phase).toBe("restart_required")
      );
      expect(f.release).toHaveBeenCalledWith(true);
      expect(f.api.current().transfer?.message).toMatch(message);
      f.replace();
      f.api.install();
      f.api.download();
      expect(f.api.current().transfer?.phase).toBe("restart_required");
      expect(f.transport.download).toHaveBeenCalledOnce();
      expect(f.transport.install).toHaveBeenCalledOnce();
    }
  );
  it("keeps the verified ZIP when another CLI appears at the last check before native staging", async () => {
    const f = fixture();
    f.transport.install.mockRejectedValueOnce(
      new UpdatePreparationError("processes")
    );
    f.api.download();
    f.downloaded.resolve();
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("ready")
    );
    f.api.install();
    f.prepared.resolve();
    await vi.waitFor(() =>
      expect(f.api.current().transfer?.phase).toBe("blocked")
    );
    f.api.install();
    await vi.waitFor(() =>
      expect(f.transport.install).toHaveBeenCalledTimes(2)
    );
    expect(f.transport.download).toHaveBeenCalledOnce();
  });
  it("keeps the fence across the native staging delay and explains why Koed should stay open", async () => {
    const f = fixture();
    vi.useFakeTimers();
    try {
      f.api.download();
      f.downloaded.resolve();
      await vi.advanceTimersByTimeAsync(0);
      f.api.install();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(f.api.current().transfer?.message).toBeUndefined();
      f.transport.install.mockImplementationOnce(
        () => new Promise<void>(() => {})
      );
      f.prepared.resolve();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(f.api.current().transfer?.message).toContain("Leave Koed open");
      expect(f.release).not.toHaveBeenCalled();
    } finally {
      f.api.dispose();
      vi.useRealTimers();
    }
  });
});
