import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const observed = vi.hoisted(() => ({
  current: {} as Record<string, unknown>
}));
vi.mock("@koed-labs/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@koed-labs/server")>()),
  runPersonalSyncCommand: async () => ({ ok: true, groups: [{ members: [] }] }),
  observeRuntimeLifecycle: () => observed.current
}));

vi.mock("@koed-labs/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@koed-labs/shared")>()),
  readDesktopLocalCredentialAuthorization: () => ({ authorization: "test" })
}));

import { createDesktopRuntimeUpdateGate } from "../../../../packages/koed-server/src/desktop-runtime-update.js";
import {
  DESKTOP_COLLABORATION_BROKER_PROTOCOL_VERSION,
  type DesktopCollaborationBrokerParentMessage,
  resolveKoedServerPaths,
  saveDesktopRunIntent
} from "@koed-labs/server";
import {
  COLLABORATION_CONTRACT_VERSION,
  collaborationSafeErrorMessages
} from "@koed-labs/shared";
import { createKoedServerManager } from "./manager.js";
import { requireExclusiveMacExecutable } from "./update-preparation.js";

const resourcesPath = "/app/Contents/Resources";
const sourceVersion = "1.8.0";
const targetVersion = "1.9.0";

const stopped = {
  state: "stopped",
  epoch: "stopped",
  message: "Koed is not running."
};
const live = (pid: number) => ({
  state: "running",
  epoch: `${pid}:live`,
  message: "Koed is running.",
  pid
});
const lifecycleReply = (
  observation: Record<string, unknown>,
  owned: boolean
) => ({
  ...observation,
  owner: { kind: "desktop", installationId: "a".repeat(32) },
  owned
});

const signingTeam = "TEAM012345";
const homes: string[] = [];
const verifiedHome = () => {
  const home = mkdtempSync(resolve(realpathSync(tmpdir()), "koed-lifecycle-"));
  homes.push(home);
  mkdirSync(resolve(home, "run"), { recursive: true });
  writeFileSync(resolve(home, "run", "last-verification.json"), "{}");
  return home;
};
afterEach(() =>
  homes
    .splice(0)
    .forEach((home) => rmSync(home, { recursive: true, force: true }))
);
beforeEach(() => {
  observed.current = { ...stopped };
});

const fakeBroker = (sessionToken: string, onExit: () => void) => {
  const headers = {
    protocolVersion: DESKTOP_COLLABORATION_BROKER_PROTOCOL_VERSION,
    contractVersion: COLLABORATION_CONTRACT_VERSION,
    sessionToken
  };
  const child = Object.assign(new EventEmitter(), {
    send(message: DesktopCollaborationBrokerParentMessage) {
      if (message.type === "shutdown") {
        setImmediate(() => {
          onExit();
          child.emit("exit", 0, null);
        });
      } else if (message.type === "command") {
        const { contractVersion, requestId, command } = message.command;
        queueMicrotask(() =>
          child.emit("message", {
            ...headers,
            type: "command_result",
            envelopeId: message.envelopeId,
            ownerId: message.ownerId,
            result: {
              contractVersion,
              requestId,
              command,
              ok: false,
              error: {
                code: "offline",
                userMessage: collaborationSafeErrorMessages.offline,
                retryable: true,
                retryAfterMs: null
              }
            }
          })
        );
      }
      return true;
    }
  });
  queueMicrotask(() =>
    child.emit("message", { ...headers, type: "ready", brokerPid: 4242 })
  );
  return child;
};

const harness = (
  home: string,
  lifecycleResult: () =>
    | Record<string, unknown>
    | Promise<Record<string, unknown>>,
  options: {
    failSupervisorStart?: boolean;
    startupFailure?: string;
    managementStderr?: string;
    invalidManagementHandshake?: boolean;
    supervisorStopped?: () => void;
    deferSupervisorStop?: (exit: () => void) => void;
    stopExitCode?: number;
    statusReply?: (action: string) => Promise<Record<string, unknown>>;
    verifyExclusiveUpdateExecutable?: (supervisorPid?: number) => Promise<void>;
    daemonReady?: (pid: number) => void;
    runtimeReady?: (pid: number) => void;
    productVersion?: string;
    verifyReplacementBundle?: (team: string) => Promise<boolean>;
    verifyNativeUpdateFinished?: () => Promise<boolean>;
    updateGate?: ReturnType<typeof createDesktopRuntimeUpdateGate>;
  } = {}
) => {
  const spawned: EventEmitter[] = [];
  const actions: string[] = [];
  const starts: Record<string, unknown>[] = [];
  const updateGate =
    options.updateGate ??
    createDesktopRuntimeUpdateGate(
      resolve(home, "install-reservations"),
      () => "11111111-1111-1111-1111-111111111111"
    );
  const startPairingServer = vi.fn(async () => ({
    relayUrl: "http://127.0.0.1:7123/pds",
    close: async () => {}
  }));
  const brokerExited = vi.fn();
  const spawn = vi.fn(
    (
      _command: string,
      args: string[],
      childOptions: { env: NodeJS.ProcessEnv; detached?: boolean }
    ) => {
      if (args.includes("collaboration-broker")) {
        return fakeBroker(
          childOptions.env.KOED_DESKTOP_COLLABORATION_BROKER_SESSION_TOKEN!,
          brokerExited
        );
      }
      const child = Object.assign(new EventEmitter(), {
        killed: false,
        connected: true,
        stderr: new EventEmitter(),
        pid: 4000 + spawned.length,
        kill: vi.fn(() => true),
        disconnect: vi.fn(),
        unref: vi.fn(),
        send(message: Record<string, unknown>) {
          if (message.type === "koed.desktop.supervisor.init") {
            if (
              message.mode === "privacy-management" &&
              options.managementStderr
            ) {
              queueMicrotask(() => {
                if (options.invalidManagementHandshake)
                  child.emit("message", {});
                else child.emit("disconnect");
                setTimeout(() => {
                  child.stderr.emit("data", options.managementStderr);
                  child.stderr.emit("close");
                }, 0);
              });
              return;
            }
            if (message.mode === undefined && options.startupFailure) {
              queueMicrotask(() => {
                observed.current = {
                  state: "starting",
                  epoch: `${child.pid}:starting`,
                  pid: child.pid
                };
                manager.lifecycle.refresh();
                observed.current = { ...stopped };
                manager.lifecycle.refresh();
                child.emit("message", {
                  type: "koed.desktop.supervisor.start-failed",
                  nonce: message.nonce,
                  childPid: child.pid,
                  bundleDigest: "a".repeat(64),
                  mode: "runtime",
                  error: options.startupFailure
                });
              });
              return;
            }
            if (message.mode === undefined && options.failSupervisorStart) {
              queueMicrotask(() => child.emit("exit", 0, null));
              return;
            }
            queueMicrotask(() => {
              if (message.mode === "daemon") options.daemonReady?.(child.pid);
              if (message.mode === undefined) options.runtimeReady?.(child.pid);
              if (message.mode === "daemon" || message.mode === undefined)
                starts.push(message);
              child.emit("message", {
                type: "koed.desktop.supervisor.ready",
                nonce: message.nonce,
                childPid: child.pid,
                bundleDigest: "a".repeat(64),
                mode: message.mode
              });
            });
          } else if (message.type === "koed.desktop.status.request") {
            actions.push(String(message.action));
            const result =
              message.action === "lifecycle"
                ? lifecycleResult()
                : (options.statusReply?.(String(message.action)) ?? {
                    ok: true,
                    api: { state: "healthy" }
                  });
            void Promise.resolve(result).then((resolvedResult) =>
              queueMicrotask(() =>
                child.emit("message", {
                  ...message,
                  type: "koed.desktop.status.response",
                  result: resolvedResult
                })
              )
            );
          } else if (message.type === "koed.desktop.supervisor.stop") {
            const exit = () => {
              options.supervisorStopped?.();
              child.emit("exit", options.stopExitCode ?? 0, null);
            };
            if (options.deferSupervisorStop) options.deferSupervisorStop(exit);
            else queueMicrotask(exit);
          }
        }
      });
      spawned.push(child);
      return child;
    }
  );
  const execFile = vi.fn((_command, _args, _options, callback) =>
    callback(null, JSON.stringify({ ok: true, state: "stopped" }), "")
  );
  const manager = createKoedServerManager({
    startPairingServer: startPairingServer as never,
    repoRoot: "/repo",
    cliPath: "/repo/cli.js",
    environment: { KOED_HOME: home },
    createCliInvocation: (args) => ({ command: "/node", args, env: {} }),
    createSupervisorInvocation: () => ({
      command: "/electron",
      args: ["private-entry.js"],
      env: {}
    }),
    packagedResourcesPath: resourcesPath,
    platform: "darwin",
    productVersion: options.productVersion ?? sourceVersion,
    updateGate,
    verifyReplacementBundle:
      options.verifyReplacementBundle ?? (async () => true),
    verifyNativeUpdateFinished:
      options.verifyNativeUpdateFinished ?? (async () => true),
    verifyExclusiveUpdateExecutable:
      options.verifyExclusiveUpdateExecutable ?? (async () => {}),
    existsSync: () => true,
    execFile,
    spawn: spawn as never,
    openExternal: async () => undefined
  });
  return {
    manager: {
      ...manager,
      prepareForUpdate: (version: string) =>
        manager.prepareForUpdate(version, signingTeam)
    },
    spawn,
    spawned,
    brokerExited,
    startPairingServer,
    loadCollaboration: () =>
      manager.handlers.collaboration!(
        {
          contractVersion: COLLABORATION_CONTRACT_VERSION,
          requestId: "768ae5ae-fcbe-4e17-9d83-14a97d5f92a6",
          command: "collaboration.load",
          input: {}
        },
        {
          ownerId: "renderer-1",
          signal: new AbortController().signal,
          emitCollaborationEvent: () => {}
        }
      ),
    actions,
    starts,
    execFile,
    updateGate
  };
};

describe("Desktop manager shared lifecycle", () => {
  it("converts a linked runtime to one verified detached supervisor and leaves it running on quit", async () => {
    const home = verifiedHome();
    const { manager, spawn, spawned, startPairingServer } = harness(
      home,
      () =>
        lifecycleReply(observed.current, observed.current.state === "running"),
      {
        supervisorStopped: () => {
          observed.current = { ...stopped };
        },
        daemonReady: (pid) => {
          observed.current = { ...live(pid), desktopDaemon: true };
        },
        statusReply: async () => ({
          ok: true,
          api: { state: "healthy", url: "http://127.0.0.1:29321" }
        })
      }
    );
    const started = (await manager.handlers.start_daemon()) as {
      startedPid: number;
    };
    observed.current = live(started.startedPid);

    await expect(manager.enableDaemon()).resolves.toMatchObject({
      ok: true,
      mode: "daemon"
    });
    expect(
      spawn.mock.calls.filter(([, , options]) => options.detached)
    ).toHaveLength(1);
    expect(startPairingServer).toHaveBeenCalledOnce();
    expect(observed.current.pid).not.toBe(started.startedPid);
    await expect(manager.shutdown()).resolves.toMatchObject({
      state: "detached"
    });
    expect(spawned.at(-1)).toMatchObject({ disconnect: expect.any(Function) });
    expect(
      (spawned.at(-1) as unknown as { disconnect: ReturnType<typeof vi.fn> })
        .disconnect
    ).toHaveBeenCalledOnce();
  });

  it("does not convert or stop a separately started same-install CLI runtime", async () => {
    const home = verifiedHome();
    observed.current = live(77);
    const { manager, spawn, execFile } = harness(home, () =>
      lifecycleReply(observed.current, true)
    );
    await expect(manager.enableDaemon()).rejects.toThrow(
      /separately|another|not managed/i
    );
    expect(spawn.mock.calls.every(([, , options]) => !options.detached)).toBe(
      true
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it("adopts a verified later CLI start despite a saved Stop, without spawning", async () => {
    const home = verifiedHome();
    saveDesktopRunIntent(
      resolveKoedServerPaths({ KOED_HOME: home }),
      resourcesPath,
      { mode: "desktop", stopped: true }
    );
    const { manager, execFile, starts, spawn } = harness(home, () =>
      lifecycleReply(observed.current, true)
    );
    await expect(manager.resume()).resolves.toMatchObject({ state: "stopped" });
    expect(spawn).not.toHaveBeenCalled();
    observed.current = live(77);
    const healthy = { state: "healthy" };
    execFile.mockImplementation((_cmd, _args, _opts, callback) =>
      callback(
        null,
        JSON.stringify({
          ok: true,
          ...healthy,
          koedHome: home,
          generatedAt: new Date().toISOString(),
          runtimeMode: "local-personal",
          dependencyMode: "bundled-local",
          api: { ...healthy, url: "http://127.0.0.1:29321" },
          apiToken: { ...healthy, configured: true },
          database: healthy,
          redis: healthy,
          workerQueues: healthy,
          embeddingService: healthy,
          privacyService: healthy,
          localAiRuntime: healthy
        }),
        ""
      )
    );
    await expect(manager.resume()).resolves.toMatchObject({
      ok: true,
      state: "healthy"
    });
    expect(starts).toHaveLength(0);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it("does not launch a replacement if a later CLI start exits during adoption after Stop", async () => {
    const home = verifiedHome();
    saveDesktopRunIntent(
      resolveKoedServerPaths({ KOED_HOME: home }),
      resourcesPath,
      { mode: "desktop", stopped: true }
    );
    observed.current = live(77);
    const { manager, starts, execFile } = harness(home, () => {
      observed.current = stopped;
      return { ...stopped, owned: false };
    });
    await expect(manager.resume()).resolves.toMatchObject({ state: "stopped" });
    expect(starts).toHaveLength(0);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("adopts a Desktop-owned supervisor started by the installed CLI without spawning another", async () => {
    const home = verifiedHome();
    observed.current = live(77);
    const { manager, spawn, spawned } = harness(home, () =>
      lifecycleReply(live(77), true)
    );
    await expect(manager.handlers.start_daemon()).resolves.toMatchObject({
      ok: true,
      state: "starting",
      adoptedPid: 77
    });
    // Only the short-lived management session exists, and it is closed.
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawned[0]!.listenerCount("exit")).toBe(0);
    expect(
      (spawned[0] as unknown as { kill: ReturnType<typeof vi.fn> }).kill
    ).toHaveBeenCalledWith("SIGTERM");
  });

  it("refuses a live supervisor owned by another installation or still unpinned", async () => {
    const home = verifiedHome();
    observed.current = live(78);
    const foreign = harness(home, () => lifecycleReply(live(78), false));
    await expect(
      foreign.manager.handlers.start_daemon()
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/not owned by this Desktop installation/)
    });
    const unpinned = harness(home, () => ({
      ...live(78),
      owner: null,
      owned: false
    }));
    await expect(
      unpinned.manager.handlers.start_daemon()
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/still starting/)
    });
    expect(unpinned.spawn).toHaveBeenCalledTimes(1);
  });

  it("reconnects to the single winner when a simultaneous start loses the supervisor lock", async () => {
    const home = verifiedHome();
    let winner = false;
    const { manager, spawn } = harness(
      home,
      () =>
        winner ? lifecycleReply(live(79), true) : { ...stopped, owned: false },
      { failSupervisorStart: true }
    );
    spawn.mockImplementationOnce(spawn.getMockImplementation() as never);
    const started = manager.handlers.start_daemon();
    winner = true;
    observed.current = live(79);
    await expect(started).resolves.toMatchObject({ ok: true, adoptedPid: 79 });
  });

  it("includes bounded management stderr when its handshake fails", async () => {
    const { manager } = harness(verifiedHome(), () => ({ ...stopped }), {
      managementStderr: `${"x".repeat(5000)}\nError: runtime lifecycle is locked`
    });
    const result = await manager.handlers.start_daemon();
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("runtime lifecycle is locked")
    });
    expect(String((result as { error: string }).error).length).toBeLessThan(
      4200
    );
  });

  it("retains stderr for invalid management handshakes without reclassifying failure", async () => {
    const { manager } = harness(verifiedHome(), () => ({ ...stopped }), {
      managementStderr: "Error: malformed initialization",
      invalidManagementHandshake: true
    });
    await expect(manager.handlers.start_daemon()).rejects.toThrow(
      /handshake response is invalid[\s\S]*malformed initialization/
    );
  });

  it("preserves supervisor startup failure when lifecycle stops during failed start", async () => {
    const home = verifiedHome();
    const { manager } = harness(home, () => ({ ...stopped, owned: false }), {
      startupFailure: "Team collaboration requires verified Privacy assets."
    });
    await expect(manager.handlers.start_daemon()).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("Privacy")
    });
  });

  it("does not start when stop lands while the start is inspecting the instance", async () => {
    const home = verifiedHome();
    const { manager, spawn } = harness(home, () => {
      void manager.stop();
      return { ...stopped, owned: false };
    });
    await expect(manager.handlers.start_daemon()).resolves.toMatchObject({
      ok: false,
      state: "stopped"
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("refreshes a completed external stop before capturing the next start generation", async () => {
    const home = verifiedHome();
    observed.current = live(82);
    let resolveLifecycle!: (value: Record<string, unknown>) => void;
    const pendingLifecycle = new Promise<Record<string, unknown>>((resolve) => {
      resolveLifecycle = resolve;
    });
    const { manager, spawn } = harness(home, () => pendingLifecycle);
    manager.lifecycle.refresh();
    observed.current = { ...stopped };
    const starting = manager.handlers.start_daemon();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));

    manager.lifecycle.refresh();
    resolveLifecycle({ ...stopped, owned: false });

    await expect(starting).resolves.toMatchObject({
      ok: true,
      state: "starting",
      startedPid: 4001
    });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("does not start after shutdown while CLI ownership inspection is pending", async () => {
    const home = verifiedHome();
    let resolveLifecycle!: (value: Record<string, unknown>) => void;
    const pendingLifecycle = new Promise<Record<string, unknown>>((resolve) => {
      resolveLifecycle = resolve;
    });
    const { manager, spawn } = harness(home, () => pendingLifecycle);
    const starting = manager.handlers.start_daemon();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));

    await expect(manager.shutdown()).resolves.toMatchObject({
      state: "detached"
    });
    resolveLifecycle({ ...stopped, owned: false });

    await expect(starting).resolves.toMatchObject({
      ok: false,
      state: "stopped"
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("leaves an adopted instance running on quit but stops the one Desktop started", async () => {
    const home = verifiedHome();
    observed.current = live(80);
    const adopted = harness(home, () => lifecycleReply(live(80), true));
    await adopted.manager.handlers.start_daemon();
    await expect(adopted.manager.shutdown()).resolves.toMatchObject({
      state: "detached"
    });
    expect(
      adopted.execFile.mock.calls.some(([, args]) =>
        (args as string[]).includes("stop")
      )
    ).toBe(false);

    observed.current = { ...stopped };
    const owned = harness(home, () => ({ ...stopped, owned: false }));
    await owned.manager.handlers.start_daemon();
    await expect(owned.manager.shutdown()).resolves.toMatchObject({
      ok: true,
      state: "stopped"
    });
  });

  it("reports an externally stopped verified instance as Stopped without running diagnostics", async () => {
    const home = verifiedHome();
    const { manager, spawn, execFile } = harness(home, () => stopped as never);
    observed.current = { ...stopped };
    await expect(manager.handlers.status()).resolves.toMatchObject({
      lifecycle: { state: "stopped", message: "Koed is not running." },
      api: { state: "needs_attention" }
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not stop or adopt a live CLI instance, even one sharing Desktop's installation", async () => {
    observed.current = live(91);
    const { manager, spawned, execFile } = harness(verifiedHome(), () =>
      lifecycleReply(live(91), true)
    );
    await manager.handlers.start_daemon();
    const count = spawned.length;
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /CLI or Desktop that started/
    );
    expect(spawned).toHaveLength(count);
    expect(
      execFile.mock.calls.some(([, args]) =>
        (args as string[]).includes("stop")
      )
    ).toBe(false);
  });

  it("requires the privately owned supervisor to acknowledge its live pin, exit cleanly, and release lifecycle state", async () => {
    const checkExecutable = vi.fn(async (_supervisorPid?: number) => {});
    const { manager, spawned, execFile, startPairingServer } = harness(
      verifiedHome(),
      () => lifecycleReply(observed.current, true),
      {
        supervisorStopped: () => {
          observed.current = { ...stopped };
        },
        runtimeReady: (pid) => {
          observed.current = live(pid);
        },
        statusReply: async () => ({
          ok: true,
          api: { state: "healthy", url: "http://127.0.0.1:29321" }
        }),
        verifyExclusiveUpdateExecutable: checkExecutable
      }
    );
    await manager.handlers.start_daemon();
    observed.current = live(4001);
    await manager.prepareForUpdate(targetVersion);
    expect(checkExecutable.mock.calls).toEqual([[4001], []]);
    await manager.verifyUpdatePreparation();
    expect(checkExecutable).toHaveBeenCalledTimes(3);
    await expect(manager.handlers.start_daemon()).rejects.toThrow(
      /preparing to install/
    );
    await expect(manager.resume()).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(/preparing to install/)
    });
    await expect(manager.stop()).rejects.toThrow(/preparing to install/);
    expect(spawned).toHaveLength(2);
    expect(execFile).not.toHaveBeenCalled();
    await manager.releaseUpdatePreparation();
    expect(startPairingServer).toHaveBeenCalledOnce();
    expect(observed.current).toMatchObject({ state: "running", pid: 4003 });
  });

  it("signals failed internal restore only on the preparation that failed", async () => {
    const { manager } = harness(
      verifiedHome(),
      () => lifecycleReply(observed.current, true),
      {
        supervisorStopped: () => {
          observed.current = { ...stopped };
        },
        verifyExclusiveUpdateExecutable: async (pid) => {
          if (!pid) throw new Error("post-stop check failed");
        }
      }
    );
    await manager.handlers.start_daemon();
    observed.current = live(4001);
    // The restarted supervisor never reports a running lifecycle.
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toMatchObject(
      {
        reason: "restore"
      }
    );
    await manager.releaseUpdatePreparation();
    await expect(
      manager.prepareForUpdate(targetVersion)
    ).rejects.not.toMatchObject({
      reason: "restore"
    });
  });

  it.each([
    ["setup_core", "setup-core"],
    ["repair_codex", "repair-codex"]
  ] as const)(
    "refuses updates during live %s and refuses new mutations during update preparation",
    async (command, action) => {
      let finishMutation!: (reply: Record<string, unknown>) => void;
      const mutation = new Promise<Record<string, unknown>>((resolve) => {
        finishMutation = resolve;
      });
      let confirmOwner!: (reply: Record<string, unknown>) => void;
      const ownership = new Promise<Record<string, unknown>>((resolve) => {
        confirmOwner = resolve;
      });
      const stoppedSpy = vi.fn(() => {
        observed.current = { ...stopped };
      });
      const { manager, actions } = harness(
        verifiedHome(),
        () =>
          observed.current.state === "running"
            ? ownership
            : lifecycleReply(stopped, false),
        { supervisorStopped: stoppedSpy, statusReply: async () => mutation }
      );
      await manager.handlers.start_daemon();
      observed.current = live(4001);
      const pending = manager.handlers[command]();
      expect(actions).toContain(action);
      await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
        /current Koed operation/
      );
      expect(stoppedSpy).not.toHaveBeenCalled();
      finishMutation({ ok: true });
      await pending;
      const preparation = manager.prepareForUpdate(targetVersion);
      expect(actions.at(-1)).toBe("lifecycle");
      await expect(manager.handlers[command]()).rejects.toThrow(
        /preparing to install/
      );
      expect(actions.filter((item) => item === action)).toHaveLength(1);
      confirmOwner(lifecycleReply(observed.current, true));
      await preparation;
      expect(stoppedSpy).toHaveBeenCalledOnce();
    }
  );

  it("does not treat a timed-out live mutation as confirmed complete", async () => {
    const stoppedSpy = vi.fn();
    const { manager } = harness(
      verifiedHome(),
      () => lifecycleReply(observed.current, true),
      {
        statusReply: () => new Promise(() => {}),
        supervisorStopped: stoppedSpy
      }
    );
    await manager.handlers.start_daemon();
    observed.current = live(4001);
    vi.useFakeTimers();
    try {
      const pending = expect(manager.handlers.setup_core()).rejects.toThrow(
        /timed out/
      );
      await vi.advanceTimersByTimeAsync(330_000);
      await pending;
      await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
        /could not confirm.*finished/
      );
      expect(stoppedSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["desktop", "daemon", "stopped"] as const)(
    "restores %s across the fenced handoff",
    async (mode) => {
      const home = verifiedHome();
      const paths = resolveKoedServerPaths({ KOED_HOME: home });
      const owner = { resourcesPath, productVersion: sourceVersion };
      const checkExecutable = vi.fn(async (_supervisorPid?: number) => {});
      const { manager, updateGate, execFile, brokerExited, loadCollaboration } =
        harness(home, () => lifecycleReply(observed.current, true), {
          verifyExclusiveUpdateExecutable: checkExecutable,
          supervisorStopped: () => {
            observed.current = { ...stopped };
          }
        });
      const realRequestStop = updateGate.requestStop;
      const requestStop = vi
        .spyOn(updateGate, "requestStop")
        .mockImplementation((paths, installation, id, epoch) => {
          realRequestStop(paths, installation, id, epoch);
          if (mode !== "daemon") return;
          expect(
            updateGate.acceptMaintenanceRequest(paths, installation, epoch)
          ).toBe(id);
          expect(() =>
            updateGate.claim(paths, owner, undefined, () => {})
          ).toThrow(/update/i);
          observed.current = { ...stopped };
          updateGate.noteCleanExit(paths, id);
        });
      if (mode === "desktop") {
        const start = (await manager.handlers.start_daemon()) as {
          startedPid: number;
        };
        observed.current = live(start.startedPid);
      } else if (mode === "daemon") {
        observed.current = {
          ...live(880001),
          processIdentity: "old-daemon",
          desktopDaemon: true
        };
      }
      await loadCollaboration();
      await manager.prepareForUpdate(targetVersion);
      expect(brokerExited).toHaveBeenCalledBefore(checkExecutable);
      await manager.verifyUpdatePreparation();
      manager.armUpdatePreparation();
      manager.confirmUpdateHandoff("update.Abc1234");
      expect(requestStop).toHaveBeenCalledTimes(mode === "stopped" ? 0 : 1);
      if (mode === "daemon")
        expect(checkExecutable.mock.calls).toEqual([[880001], [], []]);
      expect(execFile).not.toHaveBeenCalled();
      expect(() => updateGate.claim(paths, owner, undefined, () => {})).toThrow(
        /update/i
      );

      let finishVerification!: (ok: boolean) => void;
      const verification = new Promise<boolean>((done) => {
        finishVerification = done;
      });
      const target = harness(
        home,
        () => lifecycleReply(observed.current, true),
        {
          updateGate,
          productVersion: targetVersion,
          verifyReplacementBundle: () => verification,
          statusReply: async () => ({
            ok: true,
            api: { state: "healthy", url: "http://127.0.0.1:29321" }
          }),
          daemonReady: (pid) => {
            observed.current = { ...live(pid), desktopDaemon: true };
          },
          runtimeReady: (pid) => {
            observed.current = live(pid);
          }
        }
      );
      const restore = target.manager.resume();
      try {
        await expect(target.manager.handlers.status()).resolves.toMatchObject({
          updateRecoveryPending: true,
          lifecycle: { state: "starting" }
        });
        expect(target.spawn).not.toHaveBeenCalled();
      } finally {
        finishVerification(true);
        await expect(restore).resolves.toMatchObject({ ok: true });
      }
      await expect(
        target.manager.handlers.status()
      ).resolves.not.toHaveProperty("updateRecoveryPending");
      expect(
        updateGate.replacement(paths, {
          ...owner,
          productVersion: targetVersion
        })
      ).toBeUndefined();
      expect(target.startPairingServer).toHaveBeenCalledTimes(
        mode === "stopped" ? 0 : 1
      );
      if (mode === "stopped") {
        expect(target.spawn).not.toHaveBeenCalled();
        await expect(target.manager.resume()).resolves.toMatchObject({
          state: "stopped"
        });
      } else {
        expect(target.starts).toEqual([
          expect.objectContaining({ updateId: expect.any(String) })
        ]);
        expect(
          target.spawn.mock.calls.some(([, , options]) => options.detached)
        ).toBe(mode === "daemon");
        const pid = observed.current.pid;
        await expect(target.manager.shutdown()).resolves.toMatchObject({
          state: mode === "daemon" ? "detached" : "stopped"
        });
        if (mode === "daemon")
          expect(observed.current).toMatchObject({ pid, desktopDaemon: true });
      }
    }
  );

  it.each(["source", "native", "manual"])(
    "reconnects via private IPC if a daemon survived an interrupted update (%s)",
    async (recovery) => {
      const productVersion =
        recovery === "source" ? sourceVersion : targetVersion;
      const home = verifiedHome();
      const paths = resolveKoedServerPaths({ KOED_HOME: home });
      const source = { resourcesPath, productVersion: sourceVersion };
      const target = harness(
        home,
        () => lifecycleReply(observed.current, true),
        { productVersion }
      );
      const reservation = target.updateGate.reserve(
        paths,
        source,
        targetVersion,
        "daemon",
        signingTeam
      );
      if (recovery === "manual") {
        target.updateGate.authorizeManualReplacement(
          paths,
          { resourcesPath, productVersion },
          reservation.id,
          () => {}
        );
      } else if (recovery === "native") {
        target.updateGate.arm(paths, source, reservation.id);
        target.updateGate.confirmHandoff(
          paths,
          source,
          reservation.id,
          "update.Abc1234"
        );
      }
      observed.current = { ...live(880001), desktopDaemon: true };
      await expect(target.manager.resume()).resolves.toMatchObject({
        ok: true
      });
      expect(target.execFile).not.toHaveBeenCalled();
      expect(target.starts).toEqual([]);
      expect(observed.current.pid).toBe(880001);
      expect(
        target.updateGate.replacement(paths, {
          ...source,
          productVersion
        })
      ).toBeUndefined();
    }
  );

  const manualSurvivor = (livePid: number) => {
    const home = verifiedHome();
    const paths = resolveKoedServerPaths({ KOED_HOME: home });
    const source = { resourcesPath, productVersion: sourceVersion };
    const installation = { resourcesPath, productVersion: targetVersion };
    const target = harness(
      home,
      () => lifecycleReply({ ...observed.current, pid: livePid }, true),
      { productVersion: targetVersion }
    );
    const { id } = target.updateGate.reserve(
      paths,
      source,
      targetVersion,
      "daemon",
      signingTeam
    );
    target.updateGate.authorizeManualReplacement(
      paths,
      installation,
      id,
      () => {}
    );
    observed.current = { ...live(880001), desktopDaemon: true };
    return {
      ...target,
      id,
      reservation: () => target.updateGate.replacement(paths, installation)
    };
  };

  it("rejects Stop until manual recovery verifies the surviving daemon", async () => {
    const target = manualSurvivor(880001);
    const resume = target.manager.resume();
    await expect(target.manager.stop()).rejects.toThrow(/preparing to install/);
    await expect(resume).resolves.toMatchObject({ ok: true });
    expect(target.reservation()).toBeUndefined();
    expect(target.starts).toEqual([]);
  });

  it("retains the reservation when live IPC reports a different PID with the same epoch", async () => {
    const target = manualSurvivor(880002);
    await expect(target.manager.resume()).rejects.toThrow(/could not verify/);
    expect(target.reservation()?.id).toBe(target.id);
    expect(target.starts).toEqual([]);
  });

  it("refuses to stop a replaced supervisor after checking its children", async () => {
    observed.current = { ...live(880001), desktopDaemon: true };
    const { manager, updateGate } = harness(
      verifiedHome(),
      () => lifecycleReply(observed.current, true),
      {
        verifyExclusiveUpdateExecutable: async () => {
          observed.current = {
            ...observed.current,
            epoch: "880001:replacement"
          };
        }
      }
    );
    const stop = vi.spyOn(updateGate, "requestStop");
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /could not verify/
    );
    expect(stop).not.toHaveBeenCalled();
    expect(observed.current.epoch).toBe("880001:replacement");
  });

  it("leaves our daemon untouched when another Koed home is using this executable", async () => {
    const home = verifiedHome();
    observed.current = {
      ...live(880001),
      processIdentity: "old-daemon",
      desktopDaemon: true
    };
    const { manager, updateGate, spawn, brokerExited, loadCollaboration } =
      harness(home, () => lifecycleReply(observed.current, true), {
        verifyExclusiveUpdateExecutable: (supervisorPid) =>
          requireExclusiveMacExecutable(
            "/Koed",
            123,
            async () => ({
              stdout:
                "p123\nR1\nftxt\np880001\nR1\nftxt\np456\nR880001\nftxt\np789\nR1\nftxt\n",
              stderr: ""
            }),
            supervisorPid
          )
      });
    const stop = vi.spyOn(updateGate, "requestStop");
    await loadCollaboration();
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /other Koed homes/
    );
    expect(stop).not.toHaveBeenCalled();
    expect(brokerExited).toHaveBeenCalledTimes(1);
    await loadCollaboration();
    expect(
      spawn.mock.calls.filter(([, args]) =>
        args.includes("collaboration-broker")
      )
    ).toHaveLength(2);
    expect(observed.current).toMatchObject({
      pid: 880001,
      desktopDaemon: true
    });
  });

  it("requires the clean-exit receipt for a detached daemon even after its PID disappears", async () => {
    const home = verifiedHome();
    observed.current = {
      ...live(880001),
      processIdentity: "old-daemon",
      desktopDaemon: true
    };
    const { manager, updateGate } = harness(home, () =>
      lifecycleReply(observed.current, true)
    );
    vi.spyOn(updateGate, "requestStop").mockImplementation(() => {
      observed.current = { ...stopped };
    });
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /did not shut down cleanly/
    );
    await expect(manager.verifyUpdatePreparation()).rejects.toThrow();
  });

  it("blocks Stop during the short restoration window instead of losing the request silently", async () => {
    const home = verifiedHome();
    const source = harness(home, () => lifecycleReply(stopped, false));
    await source.manager.prepareForUpdate(targetVersion);
    source.manager.armUpdatePreparation();
    source.manager.confirmUpdateHandoff("update.Abc1234");
    let finishVerification!: (ok: boolean) => void;
    const verification = new Promise<boolean>((done) => {
      finishVerification = done;
    });
    const target = harness(home, () => lifecycleReply(stopped, false), {
      updateGate: source.updateGate,
      productVersion: targetVersion,
      verifyReplacementBundle: () => verification
    });
    const resume = target.manager.resume();
    await expect(target.manager.stop()).rejects.toThrow(/preparing to install/);
    finishVerification(true);
    await expect(resume).resolves.toMatchObject({ state: "stopped" });
    expect(target.spawn).not.toHaveBeenCalled();
  });

  it("retains the fence if a daemon accepts a stop and retains runtime ownership", async () => {
    const home = verifiedHome();
    writeFileSync(resolve(home, "run", "runtime-generation.json"), "{}");
    const paths = resolveKoedServerPaths({ KOED_HOME: home });
    const owner = { resourcesPath, productVersion: sourceVersion };
    observed.current = {
      ...live(880001),
      processIdentity: "live",
      desktopDaemon: true
    };
    const { manager, updateGate } = harness(home, () =>
      lifecycleReply(observed.current, true)
    );
    const requestStop = updateGate.requestStop;
    vi.spyOn(updateGate, "requestStop").mockImplementation(
      (paths, installation, id, epoch) => {
        requestStop(paths, installation, id, epoch);
        expect(
          updateGate.acceptMaintenanceRequest(paths, installation, epoch)
        ).toBe(id);
        observed.current = { ...stopped };
      }
    );
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /did not shut down cleanly/
    );
    expect(() => updateGate.claim(paths, owner, undefined, () => {})).toThrow(
      /update/i
    );
    await expect(manager.verifyUpdatePreparation()).rejects.toThrow();
  });

  it.each([false, true])(
    "recovers a clean daemon shutdown without a receipt, without staging (reopened: %s)",
    async (reopened) => {
      const home = verifiedHome();
      const paths = resolveKoedServerPaths({ KOED_HOME: home });
      const owner = { resourcesPath, productVersion: sourceVersion };
      observed.current = {
        ...live(880001),
        processIdentity: "live",
        desktopDaemon: true
      };
      const options = {
        daemonReady: (pid: number) => {
          observed.current = { ...live(pid), desktopDaemon: true };
        }
      };
      const source = harness(
        home,
        () => lifecycleReply(observed.current, true),
        options
      );
      const requestStop = source.updateGate.requestStop;
      vi.spyOn(source.updateGate, "requestStop").mockImplementation(
        (paths, installation, id, epoch) => {
          requestStop(paths, installation, id, epoch);
          expect(
            source.updateGate.acceptMaintenanceRequest(
              paths,
              installation,
              epoch
            )
          ).toBe(id);
          observed.current = { ...stopped };
          if (reopened)
            writeFileSync(
              resolve(home, "run", "runtime-generation.json"),
              "{}"
            );
        }
      );
      await expect(
        source.manager.prepareForUpdate(targetVersion)
      ).rejects.toThrow(/did not shut down cleanly/);
      await expect(source.manager.verifyUpdatePreparation()).rejects.toThrow();
      const recovered = reopened
        ? harness(home, () => lifecycleReply(observed.current, true), {
            ...options,
            updateGate: source.updateGate
          })
        : source;
      if (reopened) {
        expect(source.updateGate.replacement(paths, owner)).toBeDefined();
        rmSync(resolve(home, "run", "runtime-generation.json"));
        await expect(recovered.manager.resume()).resolves.toMatchObject({
          ok: true
        });
      }
      expect(source.updateGate.replacement(paths, owner)).toBeUndefined();
      expect(recovered.starts).toEqual([
        expect.objectContaining({ mode: "daemon" })
      ]);
      expect(recovered.starts[0]).not.toHaveProperty("updateId");
    }
  );

  it.each([targetVersion, "1.10.0"])(
    "resumes an interrupted unarmed update on verified manual install %s",
    async (productVersion) => {
      const home = verifiedHome();
      const paths = resolveKoedServerPaths({ KOED_HOME: home });
      const target = harness(
        home,
        () => lifecycleReply(observed.current, true),
        {
          productVersion,
          verifyReplacementBundle: async (team) => team === signingTeam,
          daemonReady: (pid) => {
            observed.current = { ...live(pid), desktopDaemon: true };
          }
        }
      );
      const source = { resourcesPath, productVersion: sourceVersion };
      const { id } = target.updateGate.reserve(
        paths,
        source,
        targetVersion,
        "daemon",
        signingTeam
      );
      target.updateGate.requestStop(paths, source, id, "880001:old");
      await expect(target.manager.resume()).resolves.toMatchObject({
        ok: true
      });
      expect(target.starts).toEqual([
        expect.objectContaining({ mode: "daemon", updateId: id })
      ]);
      expect(target.updateGate.replacement(paths, source)).toBeUndefined();
    }
  );

  it("honors Stop during verification of a manual Desktop-linked replacement", async () => {
    const home = verifiedHome();
    const paths = resolveKoedServerPaths({ KOED_HOME: home });
    const source = { resourcesPath, productVersion: sourceVersion };
    const target = harness(home, () => lifecycleReply(stopped, false), {
      productVersion: targetVersion,
      verifyReplacementBundle: async () => {
        await target.manager.stop();
        return true;
      }
    });
    const { id } = target.updateGate.reserve(
      paths,
      source,
      targetVersion,
      "desktop",
      signingTeam
    );
    target.updateGate.requestStop(paths, source, id, "880001:old");
    await expect(target.manager.resume()).resolves.toMatchObject({
      state: "stopped"
    });
    expect(target.starts).toEqual([]);
    expect(target.updateGate.replacement(paths, source)).toBeUndefined();
  });

  it.each(["wrong team", "active owner", "explicit Stop"])(
    "guards unarmed manual recovery: %s",
    async (scenario) => {
      const home = verifiedHome();
      const paths = resolveKoedServerPaths({ KOED_HOME: home });
      const productVersion = "1.10.0";
      const verify = vi.fn(
        async (team: string) =>
          team === signingTeam && scenario !== "wrong team"
      );
      const target = harness(
        home,
        () => lifecycleReply(observed.current, true),
        {
          productVersion,
          verifyReplacementBundle: verify
        }
      );
      if (scenario === "explicit Stop") await target.manager.stop();
      const source = { resourcesPath, productVersion: sourceVersion };
      target.updateGate.reserve(
        paths,
        source,
        targetVersion,
        "daemon",
        signingTeam
      );
      if (scenario === "active owner")
        observed.current = { ...live(880001), desktopDaemon: true };
      if (scenario === "explicit Stop") {
        await expect(target.manager.resume()).resolves.toMatchObject({
          state: "stopped"
        });
        expect(target.updateGate.replacement(paths, source)).toBeUndefined();
        await target.manager.resume();
      } else {
        await expect(target.manager.resume()).rejects.toThrow();
        expect(target.updateGate.replacement(paths, source)).toBeDefined();
      }
      expect(verify).toHaveBeenCalledExactlyOnceWith(signingTeam);
      expect(target.starts).toEqual([]);
    }
  );

  it("restores the prior mode on a newer signed app after an unconfirmed handoff and reboot", async () => {
    const home = verifiedHome();
    const paths = resolveKoedServerPaths({ KOED_HOME: home });
    const owner = { resourcesPath, productVersion: sourceVersion };
    let boot = "11111111-1111-1111-1111-111111111111";
    const updateGate = createDesktopRuntimeUpdateGate(
      resolve(home, "install-reservations"),
      () => boot
    );
    const reservation = updateGate.reserve(
      paths,
      owner,
      targetVersion,
      "daemon",
      signingTeam
    );
    updateGate.arm(paths, owner, reservation.id);
    const verify = vi.fn(async (team: string) => team === signingTeam);
    const target = harness(home, () => lifecycleReply(observed.current, true), {
      updateGate,
      productVersion: "1.10.0",
      verifyReplacementBundle: verify,
      daemonReady: (pid) => {
        observed.current = { ...live(pid), desktopDaemon: true };
      }
    });
    await expect(target.manager.resume()).rejects.toThrow(/restart your Mac/i);
    expect(target.starts).toHaveLength(0);
    boot = "22222222-2222-2222-2222-222222222222";
    await expect(target.manager.resume()).resolves.toMatchObject({ ok: true });
    expect(verify).toHaveBeenLastCalledWith(signingTeam);
    expect(target.starts).toEqual([
      expect.objectContaining({ mode: "daemon", updateId: reservation.id })
    ]);
    expect(
      updateGate.replacement(paths, { ...owner, productVersion: "1.10.0" })
    ).toBeUndefined();
  });

  it("does not run an unsigned replacement or consume its reservation", async () => {
    const home = verifiedHome();
    const source = harness(home, () => lifecycleReply(stopped, false));
    await source.manager.prepareForUpdate(targetVersion);
    source.manager.armUpdatePreparation();
    const verify = vi.fn(async (team: string) => team === "OTHER12345");
    const target = harness(home, () => lifecycleReply(stopped, false), {
      updateGate: source.updateGate,
      productVersion: targetVersion,
      verifyReplacementBundle: verify
    });
    await expect(target.manager.resume()).rejects.toThrow(/could not verify/);
    expect(verify).toHaveBeenCalledExactlyOnceWith(signingTeam);
    expect(target.spawn).not.toHaveBeenCalled();
    expect(() =>
      source.updateGate.assertAvailable({
        resourcesPath,
        productVersion: targetVersion
      })
    ).toThrow(/update/i);
  });

  it.each(["koed-server.lock", "runtime-generation.json", "koed-server.json"])(
    "refuses installation when a stopped observation masks retained %s",
    async (file) => {
      const home = verifiedHome();
      writeFileSync(resolve(home, "run", file), "{}");
      const { manager, execFile, spawned } = harness(home, () => ({
        ...stopped
      }));
      await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
        /could not verify/
      );
      expect(spawned).toHaveLength(0);
      expect(execFile).not.toHaveBeenCalled();
    }
  );

  it.each([
    "retry",
    "reopen",
    "reopen before exit",
    "explicit stop",
    "early stop",
    "failed exit"
  ] as const)(
    "reconciles a linked stop that completes after the install wait (%s)",
    async (recovery) => {
      const home = verifiedHome();
      const paths = resolveKoedServerPaths({ KOED_HOME: home });
      const owner = { resourcesPath, productVersion: sourceVersion };
      let exit!: () => void;
      const options = {
        runtimeReady: (pid: number) => {
          observed.current = live(pid);
        }
      };
      const lifecycle = () => lifecycleReply(observed.current, true);
      const source = harness(home, lifecycle, {
        ...options,
        stopExitCode: recovery === "failed exit" ? 1 : 0,
        deferSupervisorStop: (finish) => {
          exit = finish;
        },
        supervisorStopped: () => {
          observed.current = { ...stopped };
        }
      });
      await source.manager.handlers.start_daemon();
      vi.useFakeTimers();
      try {
        const blocked = expect(
          source.manager.prepareForUpdate(targetVersion)
        ).rejects.toThrow(/did not shut down cleanly/);
        if (recovery === "early stop") {
          await vi.advanceTimersByTimeAsync(0);
          expect(exit).toBeDefined();
          await expect(source.manager.stop()).resolves.toMatchObject({
            ok: true
          });
        }
        await vi.advanceTimersByTimeAsync(60_001);
        await blocked;
      } finally {
        vi.useRealTimers();
      }
      expect(source.updateGate.replacement(paths, owner)).toMatchObject({
        resume: "desktop",
        stopEpoch: observed.current.epoch
      });
      await expect(source.manager.verifyUpdatePreparation()).rejects.toThrow();
      await expect(
        source.manager.prepareForUpdate(targetVersion)
      ).rejects.toThrow();
      if (recovery === "explicit stop")
        await expect(source.manager.stop()).resolves.toMatchObject({
          ok: true
        });
      if (recovery === "reopen" || recovery === "reopen before exit")
        await source.manager.shutdown();
      if (recovery !== "reopen before exit") exit();
      if (recovery === "reopen before exit") {
        const reopened = harness(home, lifecycle, {
          ...options,
          updateGate: source.updateGate
        });
        const resumed = expect(
          reopened.manager.resume()
        ).resolves.toMatchObject({ ok: true, state: "stopped" });
        await expect(reopened.manager.stop()).resolves.toMatchObject({
          ok: true,
          state: "stopping"
        });
        expect(reopened.execFile).not.toHaveBeenCalled();
        expect(source.updateGate.replacement(paths, owner)).toBeDefined();
        exit();
        await resumed;
        expect(reopened.starts).toHaveLength(0);
      } else if (recovery === "reopen") {
        const reopened = harness(home, lifecycle, {
          ...options,
          updateGate: source.updateGate
        });
        await expect(reopened.manager.resume()).resolves.toMatchObject({
          ok: true
        });
        expect(reopened.starts).toHaveLength(1);
        expect(reopened.starts[0]).not.toHaveProperty("mode");
        expect(source.starts).toHaveLength(1);
      } else if (recovery === "retry" || recovery === "failed exit") {
        await vi.waitFor(() => expect(source.starts).toHaveLength(2));
        expect(source.starts[1]).not.toHaveProperty("mode");
      } else {
        await vi.waitFor(() =>
          expect(source.updateGate.replacement(paths, owner)).toBeUndefined()
        );
        expect(source.starts).toHaveLength(1);
        await expect(source.manager.resume()).resolves.toMatchObject({
          state: "stopped"
        });
      }
      expect(source.updateGate.replacement(paths, owner)).toBeUndefined();
    }
  );

  it("does not stage after an abnormal owned exit even if lifecycle records disappeared", async () => {
    const { manager } = harness(
      verifiedHome(),
      () => lifecycleReply(observed.current, true),
      {
        stopExitCode: 1,
        runtimeReady: (pid) => {
          observed.current = live(pid);
        },
        supervisorStopped: () => {
          observed.current = { ...stopped };
        }
      }
    );
    await manager.handlers.start_daemon();
    observed.current = live(4001);
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /did not shut down cleanly/
    );
    await expect(manager.verifyUpdatePreparation()).rejects.toThrow();
  });

  it("refuses unknown state and a raced CLI start before the last native staging check", async () => {
    observed.current = { state: "unavailable", epoch: "unavailable" };
    const { manager } = harness(verifiedHome(), () => ({ ...stopped }));
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /could not verify/
    );
    observed.current = { ...stopped };
    await manager.prepareForUpdate(targetVersion);
    observed.current = live(92);
    await expect(manager.verifyUpdatePreparation()).rejects.toThrow(
      /could not verify/
    );
    await manager.releaseUpdatePreparation();
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /CLI or Desktop/
    );
  });

  it("refuses an overlapping startup instead of waiting for or interrupting it", async () => {
    let resolveLifecycle!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>((resolve) => {
      resolveLifecycle = resolve;
    });
    const { manager, spawn } = harness(verifiedHome(), () => pending);
    const starting = manager.handlers.start_daemon();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    await expect(manager.prepareForUpdate(targetVersion)).rejects.toThrow(
      /current Koed operation/
    );
    resolveLifecycle(lifecycleReply(stopped, false));
    await expect(starting).resolves.toMatchObject({
      ok: true,
      startedPid: 4001
    });
  });

  it("fences a status collected for an older supervisor epoch and notifies on external stop", async () => {
    const home = verifiedHome();
    observed.current = live(81);
    const { manager, execFile } = harness(home, () => stopped as never);
    execFile.mockImplementation(((
      _c: unknown,
      _a: unknown,
      _o: unknown,
      callback: (e: null, o: string, s: string) => void
    ) => {
      // The instance is stopped while the old full response is being collected.
      observed.current = { ...stopped };
      callback(
        null,
        JSON.stringify({
          ok: true,
          state: "healthy",
          api: { state: "healthy" }
        }),
        ""
      );
    }) as never);
    const changes: string[] = [];
    manager.lifecycle.subscribe((next) => changes.push(next.state));
    manager.lifecycle.refresh();
    observed.current = live(81);
    await expect(manager.handlers.status()).resolves.toMatchObject({
      lifecycle: { state: "stopped" }
    });
    expect(changes).toContain("stopped");
  });
});
