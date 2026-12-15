import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { runInstalledDesktopCli } from "./desktop-cli-entrypoint.js";
import type { DesktopRuntimeCapability } from "./desktop-runtime-capability.js";
import {
  readDesktopRunIntent,
  withDesktopDaemonActivationLock
} from "./desktop-daemon.js";
import { resolveKoedServerPaths } from "./paths.js";

const daemon = vi.hoisted(() => ({
  spawn: vi.fn(),
  observe: vi.fn(),
  stop: vi.fn()
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: daemon.spawn
}));
vi.mock("./runtime-lifecycle.js", async (original) => ({
  ...(await original<typeof import("./runtime-lifecycle.js")>()),
  observeRuntimeLifecycle: daemon.observe.mockReturnValue({ state: "stopped" })
}));
vi.mock("./stop.js", () => ({ stopKoedServer: daemon.stop }));

const roots: string[] = [];
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }))
);

const installation = () => {
  mkdirSync("scratch", { recursive: true });
  const root = mkdtempSync(resolve("scratch", "desktop cli "));
  roots.push(root);
  const resources = resolve(root, "My Apps/Koed.app/Contents/Resources");
  const entry = resolve(
    resources,
    "app.asar/node_modules/@koed-labs/server/dist/desktop-cli-entrypoint.js"
  );
  const executable = resolve(resources, "../MacOS/Koed");
  for (const path of [entry, executable]) {
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, "");
  }
  return { root, resources, entry, executable };
};

it("runs shared CLI commands with a verified capability and supervisor command", async () => {
  const { root, resources, entry, executable } = installation();
  const capability = { resourcesPath: resources } as DesktopRuntimeCapability;
  const verifyBundle = vi.fn(() => capability);
  const runCli = vi.fn(async () => 0);
  const home = resolve(root, "Desktop Home");
  const environment: NodeJS.ProcessEnv = {
    KOED_HOME: home,
    KOED_SERVER_DAEMON_COMMAND: "/bin/sh",
    KOED_PACKAGED_RESOURCES_PATH: "/tmp/elsewhere"
  };
  await expect(
    runInstalledDesktopCli(["status", "--json"], {
      moduleUrl: pathToFileURL(entry).href,
      executable,
      platform: "darwin",
      electronVersion: "39.8.10",
      environment,
      verifyBundle,
      runCli
    })
  ).resolves.toBe(0);
  expect(verifyBundle).toHaveBeenCalledWith(resources);
  expect(runCli).toHaveBeenCalledWith(["status", "--json"], {
    desktopRuntimeCapability: capability,
    supervisorInvocation: { startCommand: entry, cwd: home }
  });
  expect(environment.KOED_SERVER_DAEMON_COMMAND).toBeUndefined();
  expect(environment.KOED_PACKAGED_RESOURCES_PATH).toBeUndefined();
  expect(environment.KOED_PACKAGED_DESKTOP).toBe("1");
});

it.each(["stop", "restart"])(
  "does not silently succeed on CLI %s during Desktop daemon activation",
  async (command) => {
    const { root, resources, entry, executable } = installation();
    const runCli = vi.fn(async () => 0);
    const stderr = { write: vi.fn(() => true) };
    const environment = { KOED_HOME: resolve(root, "Desktop Home") };
    const options = {
      moduleUrl: pathToFileURL(entry).href,
      executable,
      platform: "darwin" as const,
      electronVersion: "39.8.10",
      environment,
      verifyBundle: () =>
        ({ resourcesPath: resources }) as DesktopRuntimeCapability,
      runCli,
      stderr
    };
    await withDesktopDaemonActivationLock(
      resolveKoedServerPaths(environment),
      async () => {
        await expect(runInstalledDesktopCli([command], options)).resolves.toBe(
          1
        );
        expect(runCli).not.toHaveBeenCalled();
        expect(stderr.write).toHaveBeenCalledWith(
          expect.stringMatching(/Wait for it to finish/)
        );
      }
    );
    await expect(runInstalledDesktopCli([command], options)).resolves.toBe(0);
    expect(runCli).toHaveBeenCalledOnce();
  }
);

it("restarts an active Desktop daemon through the private handshake, not CLI start", async () => {
  const { root, resources, entry, executable } = installation();
  const environment = { KOED_HOME: resolve(root, "home") };
  const child = Object.assign(new EventEmitter(), {
    pid: 456,
    connected: true,
    disconnect: vi.fn(),
    unref: vi.fn(),
    kill: vi.fn(),
    send(message: Record<string, unknown>) {
      expect(message.mode).toBe("daemon");
      expect(message.resourcesPath).toBe(resources);
      queueMicrotask(() =>
        child.emit("message", {
          type: "koed.desktop.supervisor.ready",
          mode: "daemon",
          nonce: message.nonce,
          childPid: 456,
          bundleDigest: "a".repeat(64)
        })
      );
    }
  });
  daemon.observe
    .mockReturnValueOnce({ desktopDaemon: true, pid: 123 })
    .mockReturnValueOnce({ desktopDaemon: true, pid: 456 });
  daemon.stop.mockReturnValueOnce({
    ok: true,
    stoppedPids: [],
    missingPids: [],
    stoppedServices: [],
    missingServices: [],
    koedHome: environment.KOED_HOME
  });
  daemon.spawn.mockReturnValueOnce(child);
  const code = await runInstalledDesktopCli(["restart"], {
    moduleUrl: pathToFileURL(entry).href,
    executable,
    platform: "darwin",
    electronVersion: "39.8.10",
    environment,
    verifyBundle: () =>
      ({ resourcesPath: resources }) as DesktopRuntimeCapability,
    runCli: async (_args, dependencies) => {
      const result = await dependencies.restart!({ environment });
      expect(result.startedPid).toBe(456);
      return result.ok ? 0 : 1;
    }
  });
  expect(code).toBe(0);
  expect(daemon.stop).toHaveBeenCalledWith(
    expect.objectContaining({ restarting: true })
  );
  expect(daemon.spawn).toHaveBeenCalledWith(
    executable,
    [entry.replace("desktop-cli-entrypoint", "desktop-supervisor-entrypoint")],
    expect.objectContaining({
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"]
    })
  );
  expect(child.disconnect).toHaveBeenCalledOnce();
  expect(child.unref).toHaveBeenCalledOnce();
  expect(
    readDesktopRunIntent(resolveKoedServerPaths(environment), resources)
  ).toEqual({ mode: "daemon", stopped: false });
});

it("fails closed before running any command outside its installation", async () => {
  const { entry } = installation();
  const runCli = vi.fn(async () => 0);
  const verifyBundle = vi.fn();
  const stderr = { write: vi.fn(() => true) };
  await expect(
    runInstalledDesktopCli(["stop"], {
      moduleUrl: pathToFileURL(entry).href,
      executable: process.execPath,
      platform: "darwin",
      electronVersion: "39.8.10",
      environment: {},
      verifyBundle,
      runCli,
      stderr
    })
  ).resolves.toBe(1);
  expect(verifyBundle).not.toHaveBeenCalled();
  expect(runCli).not.toHaveBeenCalled();
  expect(stderr.write).toHaveBeenCalledWith(
    expect.stringMatching(/could not verify its installation/)
  );
});
