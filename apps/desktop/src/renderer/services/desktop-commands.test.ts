// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi, KoedServerStatus } from "../../types.js";
import {
  DesktopCommandError,
  DesktopStatusStore,
  invokeDesktop
} from "./desktop-commands.js";

const status = (ok = true) =>
  ({
    ok,
    state: ok ? "healthy" : "needs_attention",
    generatedAt: "2026-07-23T00:00:00.000Z"
  }) as KoedServerStatus;

afterEach(() => {
  delete window.koedDesktop;
  vi.useRealTimers();
});

describe("invokeDesktop", () => {
  it("requires the protected Desktop bridge", async () => {
    await expect(invokeDesktop("status")).rejects.toBeInstanceOf(
      DesktopCommandError
    );
  });

  it("bounds every command with a timeout", async () => {
    vi.useFakeTimers();
    window.koedDesktop = {
      invoke: () => new Promise(() => undefined)
    } as DesktopApi;
    const pending = invokeDesktop("status", undefined, 25);
    const expectation = expect(pending).rejects.toThrow(
      "did not finish within 1 seconds"
    );
    await vi.advanceTimersByTimeAsync(25);
    await expectation;
  });

  it("allows aggregate status to finish after bundled-local warmup", async () => {
    vi.useFakeTimers();
    let resolve!: (value: KoedServerStatus) => void;
    window.koedDesktop = {
      invoke: () =>
        new Promise<KoedServerStatus>((done) => {
          resolve = done;
        })
    } as DesktopApi;

    const pending = invokeDesktop<KoedServerStatus>("status");
    await vi.advanceTimersByTimeAsync(120_001);
    resolve(status());

    await expect(pending).resolves.toEqual(status());
  });
});

describe("DesktopStatusStore", () => {
  it("returns the operation's authoritative status without a second probe", async () => {
    const result = { ok: true };
    const fresh = status();
    const invoke = vi
      .fn<DesktopApi["invoke"]>()
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce(fresh);
    window.koedDesktop = { invoke } as DesktopApi;
    await expect(
      new DesktopStatusStore().runWithStatus("setup_codex")
    ).resolves.toEqual({ result, status: fresh });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "setup_codex",
      "status"
    ]);
  });

  it("returns no verified status when the post-operation refresh fails", async () => {
    const invoke = vi
      .fn<DesktopApi["invoke"]>()
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("Status unavailable"));
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();
    await store.refresh();
    await expect(store.runWithStatus("repair_codex")).resolves.toEqual({
      result: { ok: true },
      status: null
    });
    expect(store.current().error).toBe("Status unavailable");
  });

  it("does not reuse a probe started before configuration completed", async () => {
    const resolvers: Array<(value: KoedServerStatus) => void> = [];
    const invoke = vi.fn(async (command: string) => {
      if (command !== "status") return { ok: true };
      return new Promise<KoedServerStatus>((resolve) =>
        resolvers.push(resolve)
      );
    });
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();
    const oldProbe = store.refresh();
    const operation = store.runWithStatus("setup_codex");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    resolvers[0]!(status(false));
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[1]!(status());
    await oldProbe;
    await expect(operation).resolves.toEqual({
      result: { ok: true },
      status: status()
    });
  });

  it("deduplicates concurrent status refreshes", async () => {
    let resolve!: (value: KoedServerStatus) => void;
    const invoke = vi.fn(
      () =>
        new Promise<KoedServerStatus>((done) => {
          resolve = done;
        })
    );
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();
    const first = store.refresh();
    const second = store.refresh();
    expect(invoke).toHaveBeenCalledTimes(1);
    resolve(status());
    await expect(first).resolves.toEqual(status());
    await expect(second).resolves.toEqual(status());
    expect(store.current().revision).toBe(1);
  });

  it("discards a response collected before a lifecycle change and collects again", async () => {
    const stale = { ...status(), generatedAt: "stale" } as KoedServerStatus;
    const current = {
      ...status(false),
      lifecycle: { state: "stopped", message: "Koed is not running." }
    } as KoedServerStatus;
    const resolvers: Array<(value: KoedServerStatus) => void> = [];
    const invoke = vi.fn(
      () =>
        new Promise<KoedServerStatus>((done) => {
          resolvers.push(done);
        })
    );
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();
    const pending = store.refresh();
    store.invalidate();
    resolvers[0]!(stale);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(store.current().status).toBeNull();
    resolvers[1]!(current);
    await expect(pending).resolves.toEqual(current);
    expect(store.current()).toMatchObject({ status: current, revision: 1 });
  });

  it.each([false, true])(
    "replaces an in-flight probe after an explicit refresh (old probe fails: %s)",
    async (rejectOldProbe) => {
      const stale = status(false);
      const current = status();
      let settleOldProbe!: () => void;
      const invoke = vi
        .fn<DesktopApi["invoke"]>()
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              settleOldProbe = () =>
                rejectOldProbe
                  ? reject(new Error("Old status request failed"))
                  : resolve(stale);
            })
        )
        .mockResolvedValueOnce(current);
      window.koedDesktop = { invoke } as DesktopApi;
      const store = new DesktopStatusStore();
      const published = vi.fn(() => store.current());
      store.subscribe(published);

      const background = store.refresh();
      const manual = store.refresh({ fresh: true });
      expect(invoke).toHaveBeenCalledTimes(1);
      settleOldProbe();

      await expect(background).resolves.toEqual(current);
      await expect(manual).resolves.toEqual(current);
      expect(invoke.mock.calls.map(([command]) => command)).toEqual([
        "status",
        "status"
      ]);
      expect(published).toHaveBeenCalledTimes(1);
      expect(store.current()).toMatchObject({
        status: current,
        error: null,
        revision: 1
      });
    }
  );

  it("does not leave the last healthy status looking current after a failed refresh", async () => {
    const invoke = vi
      .fn<DesktopApi["invoke"]>()
      .mockResolvedValueOnce(status())
      .mockRejectedValueOnce(new Error("Status timed out"));
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();
    await store.refresh();
    await store.refresh();
    expect(store.current()).toMatchObject({
      error: "Status timed out",
      status: { lifecycle: { state: "unavailable" } }
    });
  });

  it("refreshes authoritative status after a successful operation", async () => {
    const invoke = vi
      .fn<DesktopApi["invoke"]>()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(status());
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();

    await store.run("repair_codex");

    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "repair_codex",
      "status"
    ]);
    expect(store.current()).toMatchObject({
      busyCommand: null,
      error: null,
      revision: 1,
      status: status()
    });
  });

  it("uses the status returned by a check without running another full probe", async () => {
    const checkedStatus = status(false);
    const invoke = vi.fn<DesktopApi["invoke"]>().mockResolvedValue({
      ok: false,
      state: "needs_attention",
      status: checkedStatus
    });
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();
    await expect(store.runWithStatus("check_claude")).resolves.toMatchObject({
      status: checkedStatus
    });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "check_claude"
    ]);
    expect(store.current()).toMatchObject({
      status: checkedStatus,
      revision: 1,
      busyCommand: null
    });
  });

  it("does not follow a timed-out capability refresh with another status scan", async () => {
    const invoke = vi.fn<DesktopApi["invoke"]>().mockResolvedValue({
      ok: false,
      capabilityRefresh: { refreshed: false }
    });
    window.koedDesktop = { invoke } as DesktopApi;
    await expect(
      new DesktopStatusStore().runWithStatus("check_claude")
    ).resolves.toMatchObject({ status: null });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "check_claude"
    ]);
  });

  it("refreshes status after a failed client check and preserves its error", async () => {
    const invoke = vi
      .fn<DesktopApi["invoke"]>()
      .mockRejectedValueOnce(new Error("Discovery failed"))
      .mockResolvedValueOnce(status(false));
    window.koedDesktop = { invoke } as DesktopApi;
    const store = new DesktopStatusStore();
    await expect(store.run("check_claude")).rejects.toThrow("Discovery failed");
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "check_claude",
      "status"
    ]);
    expect(store.current()).toMatchObject({
      busyCommand: null,
      error: "Discovery failed",
      status: status(false)
    });
  });

  it.each(["setup_pi", "setup_claude"] as const)(
    "refreshes optional AI Client status after %s",
    async (command) => {
      const invoke = vi
        .fn<DesktopApi["invoke"]>()
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce(status());
      window.koedDesktop = { invoke } as DesktopApi;
      const store = new DesktopStatusStore();

      await store.run(command);

      expect(invoke.mock.calls.map(([name]) => name)).toEqual([
        command,
        "status"
      ]);
    }
  );
});
