import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  publishDesktopDaemon,
  readDesktopRunIntent,
  saveDesktopRunIntent
} from "./desktop-daemon.js";
import { resolveKoedServerPaths } from "./paths.js";
import {
  observeRuntimeLifecycle,
  runtimeOwnedBy
} from "./runtime-lifecycle.js";

const roots: string[] = [];
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }))
);

const owner = { kind: "desktop" as const, installationId: "a".repeat(32) };
const fixture = () => {
  mkdirSync("scratch", { recursive: true });
  const root = mkdtempSync(resolve("scratch", "runtime-lifecycle-"));
  roots.push(root);
  const paths = resolveKoedServerPaths({ KOED_HOME: resolve(root, "home") });
  mkdirSync(paths.runDir, { recursive: true });
  const write = (name: string, value: unknown) =>
    writeFileSync(resolve(paths.runDir, name), `${JSON.stringify(value)}\n`);
  return { paths, write };
};
const identities =
  (live: Record<number, string>) =>
  (pid: number): string | null =>
    live[pid] ?? null;
const pin = (pid: number, processIdentity: string) => ({
  schemaVersion: 1,
  generationId: "b".repeat(64),
  pid,
  processIdentity,
  startedAt: "2026-10-20T10:00:00.000Z",
  owner,
  pinToken: "c".repeat(64),
  source: "desktop-bundle"
});

describe("observeRuntimeLifecycle", () => {
  it("recognises a source owner only while its supervisor process identity matches", () => {
    const { paths, write } = fixture();
    const sourceOwner = {
      kind: "standalone" as const,
      installationId: "a".repeat(32)
    };
    write("koed-server.lock", {
      pid: 42,
      acquiredAt: "x",
      processIdentity: "live",
      sourceOwner
    });
    const dependencies = { resolveProcessIdentity: identities({ 42: "live" }) };
    expect(observeRuntimeLifecycle(paths, dependencies)).toMatchObject({
      state: "starting",
      owner: sourceOwner
    });
    write("koed-server.json", { pid: 42 });
    const running = observeRuntimeLifecycle(paths, dependencies);
    expect(running).toMatchObject({ state: "running", owner: sourceOwner });
    expect(runtimeOwnedBy(running, sourceOwner)).toBe(true);
    expect(
      runtimeOwnedBy(running, {
        ...sourceOwner,
        installationId: "b".repeat(32)
      })
    ).toBe(false);
    expect(
      observeRuntimeLifecycle(paths, {
        resolveProcessIdentity: identities({ 42: "reused" })
      })
    ).toMatchObject({ state: "stopped" });
  });

  it.each(["malformed", "foreign-process", "dangling-link"])(
    "does not use source ownership to bypass a %s generation pin",
    (kind) => {
      const { paths, write } = fixture();
      write("koed-server.lock", {
        pid: 42,
        acquiredAt: "x",
        processIdentity: "live",
        sourceOwner: { kind: "standalone", installationId: "a".repeat(32) }
      });
      write("koed-server.json", { pid: 42 });
      if (kind === "dangling-link")
        symlinkSync(
          resolve(paths.runDir, "absent.json"),
          paths.generationStatePath!
        );
      else
        write(
          "runtime-generation.json",
          kind === "malformed" ? {} : pin(99, "other")
        );
      expect(
        observeRuntimeLifecycle(paths, {
          resolveProcessIdentity: identities({ 42: "live" })
        })
      ).toMatchObject({ state: "starting", owner: null });
    }
  );

  it.each([
    { kind: "desktop", installationId: "a".repeat(32) },
    { kind: "standalone", installationId: "invalid" },
    { kind: "standalone", installationId: "a".repeat(32), extra: true }
  ])("rejects malformed source ownership: %j", (sourceOwner) => {
    const { paths, write } = fixture();
    write("koed-server.lock", {
      pid: 42,
      acquiredAt: "x",
      processIdentity: "live",
      sourceOwner
    });
    expect(
      observeRuntimeLifecycle(paths, {
        resolveProcessIdentity: identities({ 42: "live" })
      })
    ).toMatchObject({ state: "unavailable" });
  });

  it("reports stopped without a supervisor lock and ignores stale files", () => {
    const { paths, write } = fixture();
    expect(
      observeRuntimeLifecycle(paths, { resolveProcessIdentity: identities({}) })
    ).toMatchObject({ state: "stopped", epoch: "stopped" });
    write("koed-server.lock", {
      pid: 41,
      acquiredAt: "x",
      processIdentity: "old"
    });
    write("runtime-generation.json", pin(41, "old"));
    expect(
      observeRuntimeLifecycle(paths, {
        resolveProcessIdentity: identities({ 41: "reused" })
      }).state
    ).toBe("stopped");
  });

  it("reports a live supervisor as starting until its pin and runtime state exist", () => {
    const { paths, write } = fixture();
    const resolveProcessIdentity = identities({ 42: "live" });
    write("koed-server.lock", {
      pid: 42,
      acquiredAt: "x",
      processIdentity: "live"
    });
    expect(
      observeRuntimeLifecycle(paths, { resolveProcessIdentity })
    ).toMatchObject({ state: "starting", pid: 42, owner: null });
    write("runtime-generation.json", pin(42, "live"));
    const pinned = observeRuntimeLifecycle(paths, { resolveProcessIdentity });
    expect(pinned).toMatchObject({ state: "starting", owner });
    expect(runtimeOwnedBy(pinned, owner)).toBe(true);
    expect(
      runtimeOwnedBy(pinned, {
        kind: "standalone",
        installationId: owner.installationId
      })
    ).toBe(false);
    write("koed-server.json", {
      pid: 42,
      startedAt: "2026-10-20T10:00:01.000Z"
    });
    const running = observeRuntimeLifecycle(paths, { resolveProcessIdentity });
    expect(running).toMatchObject({ state: "running", pid: 42 });
    expect(running.epoch).toBe(pinned.epoch);
  });

  it("requires a private receipt for the exact daemon generation, not only Desktop ownership", () => {
    const { paths, write } = fixture();
    const pid = process.pid;
    const dependencies = {
      resolveProcessIdentity: identities({ [pid]: "live" })
    };
    write("koed-server.lock", {
      pid,
      acquiredAt: "x",
      processIdentity: "live"
    });
    write("runtime-generation.json", pin(pid, "live"));
    write("koed-server.json", { pid });
    const linkedOrCli = observeRuntimeLifecycle(paths, dependencies);
    expect(linkedOrCli).toMatchObject({ state: "running", owner });
    expect(linkedOrCli.desktopDaemon).toBeUndefined();
    expect(() =>
      publishDesktopDaemon(paths, { ...linkedOrCli, pid: pid + 1 })
    ).toThrow();
    publishDesktopDaemon(paths, linkedOrCli);
    expect(observeRuntimeLifecycle(paths, dependencies).desktopDaemon).toBe(
      true
    );
    write("runtime-generation.json", {
      ...pin(pid, "live"),
      generationId: "d".repeat(64)
    });
    expect(
      observeRuntimeLifecycle(paths, dependencies).desktopDaemon
    ).toBeUndefined();
  });

  it("stores explicit Stop independently of daemon mode and scopes it to the installation", () => {
    const { paths } = fixture();
    expect(readDesktopRunIntent(paths, owner.installationId)).toEqual({
      mode: "desktop",
      stopped: false
    });
    saveDesktopRunIntent(paths, owner.installationId, {
      mode: "daemon",
      stopped: true
    });
    expect(readDesktopRunIntent(paths, owner.installationId)).toEqual({
      mode: "daemon",
      stopped: true
    });
    expect(readDesktopRunIntent(paths, "b".repeat(32))).toEqual({
      mode: "desktop",
      stopped: false
    });
  });

  it("does not attribute a pin from another process to the live supervisor", () => {
    const { paths, write } = fixture();
    write("koed-server.lock", {
      pid: 43,
      acquiredAt: "x",
      processIdentity: "live"
    });
    write("runtime-generation.json", pin(99, "other"));
    expect(
      observeRuntimeLifecycle(paths, {
        resolveProcessIdentity: identities({ 43: "live", 99: "other" })
      })
    ).toMatchObject({ state: "starting", owner: null });
  });

  it("reports unavailable when a live lock identity cannot be verified", () => {
    const { paths, write } = fixture();
    write("koed-server.lock", {
      pid: 44,
      acquiredAt: "x",
      processIdentity: "live"
    });
    expect(
      observeRuntimeLifecycle(paths, {
        resolveProcessIdentity: () => null,
        isProcessRunning: (pid) => pid === 44
      }).state
    ).toBe("unavailable");
    writeFileSync(resolve(paths.runDir, "koed-server.lock"), "{");
    expect(
      observeRuntimeLifecycle(paths, { resolveProcessIdentity: identities({}) })
        .state
    ).toBe("unavailable");
  });
});
