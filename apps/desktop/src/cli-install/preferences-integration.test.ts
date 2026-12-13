import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopCliInstallManager } from "./manager.js";
import { registerCliInstallIpc } from "./ipc.js";
import { readCliInstallSettings, writeCliInstallSettings } from "./settings.js";
import { InstallSetupStore } from "../renderer/views/preferences/install-setup-store.js";
import type { CliInstallApi } from "./protocol.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const confirmDialog = (answer = true) =>
  vi.fn(async (_options: { detail?: string }) => answer);
function fixture() {
  vi.stubEnv("SHELL", "/bin/zsh");
  const root = mkdtempSync(join(tmpdir(), "koed prefs "));
  roots.push(root);
  const cliPath = join(root, "cli.js");
  const settingsFile = join(root, "settings.json");
  const destination = join(root, "custom", "koed");
  const standard = join(root, ".local/bin/koed");
  const rc = join(root, ".zshrc");
  writeFileSync(cliPath, "// entry\n");
  const manager = (app: string, fail = false, onPath?: () => void) => {
    let writes = 0;
    return createDesktopCliInstallManager({
      appPath: app,
      helperPath: join(app, "Koed"),
      cliPath,
      koedHome: join(root, "home"),
      expectedVersion: "0.9.0",
      currentPath: join(root, "custom"),
      homePath: root,
      platform: "darwin",
      probeHelper: async () => true,
      settings: readCliInstallSettings(settingsFile),
      saveSettings: (settings) => {
        if (fail && ++writes === 2) throw new Error("final save failed");
        writeCliInstallSettings(settingsFile, settings);
        if (settings.pathDirectory) onPath?.();
      }
    });
  };
  const bridge = (
    instance: ReturnType<typeof manager>,
    confirm = confirmDialog()
  ) => {
    let handler!: (event: never, value: unknown) => Promise<unknown>;
    registerCliInstallIpc({
      ipcMain: {
        handle: (_channel: string, callback: typeof handler) => {
          handler = callback;
        }
      } as never,
      allowedRendererOrigins: new Set(["https://koed.test"]),
      manager: instance,
      confirmLauncherInstall: confirm
    });
    const mainFrame = { url: "https://koed.test/index.html" };
    const event = { sender: { mainFrame }, senderFrame: mainFrame };
    const invoke = (value: unknown) => handler(event as never, value);
    const api: CliInstallApi = {
      getStatus: () =>
        invoke({ operation: "status" }) as ReturnType<
          CliInstallApi["getStatus"]
        >,
      installPrivacy: (consent, offlineSource) =>
        invoke({ operation: "install", consent, offlineSource }) as ReturnType<
          CliInstallApi["installPrivacy"]
        >,
      cancel: () => invoke({ operation: "cancel" }) as Promise<void>,
      selectOffline: () =>
        invoke({ operation: "select-offline" }) as ReturnType<
          CliInstallApi["selectOffline"]
        >,
      launcher: (operation, options) =>
        invoke({
          operation: `launcher-${operation}`,
          ...options
        }) as ReturnType<CliInstallApi["launcher"]>,
      updatePath: (operationKind, consent) =>
        invoke({
          operation: "path-update",
          operationKind,
          consent
        }) as Promise<void>,
      subscribe: () => () => {}
    };
    return { store: new InstallSetupStore(api), invoke, confirm };
  };
  return {
    root,
    cliPath,
    destination,
    standard,
    rc,
    settingsFile,
    manager,
    bridge
  };
}

describe("Preferences launcher through IPC", () => {
  it("names the default destination and shell edit, and writes nothing on Cancel", async () => {
    const f = fixture();
    const { store, confirm } = f.bridge(
      f.manager(join(f.root, "app")),
      confirmDialog(false)
    );
    await store.refresh();
    const before = store.snapshot();
    await store.installCli();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        buttons: ["Cancel", "Install"],
        defaultId: 0,
        cancelId: 0
      })
    );
    const detail = confirm.mock.calls[0]?.[0].detail;
    expect(detail).toContain(`Launcher: ${f.standard}`);
    expect(detail).toContain(`PATH directory: ${join(f.root, ".local/bin")}`);
    expect(detail).toContain(f.rc);
    expect(store.snapshot()).toEqual(before);
    expect(existsSync(f.standard)).toBe(false);
    expect(existsSync(f.rc)).toBe(false);
    expect(existsSync(f.settingsFile)).toBe(false);
  });

  it("installs once, keeps npm precedence, and finds the in-place updated app from fresh Bash", async () => {
    const f = fixture();
    vi.stubEnv("SHELL", "/bin/bash");
    const app = join(f.root, "Applications", "Koed.app");
    const helper = join(app, "Koed");
    mkdirSync(app, { recursive: true });
    writeFileSync(helper, '#!/bin/sh\nprintf "before:%s\\n" "$KOED_HOME"\n', {
      mode: 0o700
    });
    const login = join(f.root, ".bash_login");
    const rc = join(f.root, ".bashrc");
    writeFileSync(login, "# existing login file\n");
    const { store, confirm } = f.bridge(
      f.manager(app),
      confirmDialog().mockImplementation(async () => {
        expect(existsSync(f.standard)).toBe(false);
        expect(existsSync(rc)).toBe(false);
        expect(existsSync(f.settingsFile)).toBe(false);
        return true;
      })
    );
    await store.installCli();
    expect(store.snapshot().cli.stage).toBe("ready");
    expect(confirm).toHaveBeenCalledTimes(1);
    const detail = confirm.mock.calls[0]?.[0].detail;
    expect(detail).toContain(login);
    expect(detail).toContain(rc);
    expect(readFileSync(login, "utf8")).toContain(
      `# existing login file\n# >>> koed managed PATH >>>`
    );
    // Source only the fixture's startup file; Ubuntu also reads a system rc
    // with --rcfile, and its banner is not part of the launcher output.
    const run = (path = "/usr/bin:/bin") =>
      execFileSync(
        "/bin/bash",
        ["--noprofile", "--norc", "-ic", '. "$1" && koed status', "bash", rc],
        {
          env: { HOME: f.root, PATH: path },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"]
        }
      ).trim();
    expect(run()).toBe(`before:${join(f.root, "home")}`);
    writeFileSync(helper, '#!/bin/sh\nprintf "after:%s\\n" "$KOED_HOME"\n');
    expect(run()).toBe(`after:${join(f.root, "home")}`);
    const npm = join(f.root, "npm-bin");
    mkdirSync(npm);
    writeFileSync(join(npm, "koed"), "#!/bin/sh\necho npm\n", { mode: 0o700 });
    expect(run(`${npm}:/usr/bin:/bin`)).toBe("npm");
    const inode = statSync(f.standard).ino;
    const contents = readFileSync(rc, "utf8");
    confirm.mockResolvedValue(true);
    await store.installCli();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(statSync(f.standard).ino).toBe(inode);
    expect(readFileSync(rc, "utf8")).toBe(contents);
  });

  it("requires consent again after a partial PATH failure and removes managed files safely", async () => {
    const f = fixture();
    const unsafe = join(f.root, "user-rc");
    writeFileSync(unsafe, "# keep\n");
    symlinkSync(unsafe, f.rc);
    const { store, confirm } = f.bridge(f.manager(join(f.root, "app")));
    await store.installCli();
    expect(store.snapshot().cli).toMatchObject({ stage: "failed", step: 1 });
    expect(store.snapshot().cli.message).toMatch(
      /launcher was installed.*symlink/i
    );
    expect(readFileSync(unsafe, "utf8")).toBe("# keep\n");
    const inode = statSync(f.standard).ino;
    rmSync(f.rc);
    confirm.mockResolvedValueOnce(false);
    await store.installCli();
    expect(existsSync(f.rc)).toBe(false);
    expect(store.snapshot().cli.stage).toBe("failed");
    await store.installCli();
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(store.snapshot().cli.stage).toBe("ready");
    expect(statSync(f.standard).ino).toBe(inode);
    await store.removeCli();
    expect(store.snapshot().cli.stage).toBe("idle");
    expect(existsSync(f.standard)).toBe(false);
    expect(readFileSync(f.rc, "utf8")).toBe("");
  });

  it("discloses old managed PATH cleanup and only performs it after consent", async () => {
    const f = fixture();
    const app = join(f.root, "app");
    const old = f.manager(app);
    await old.launcher("install", {
      consent: true,
      destination: f.destination
    });
    await old.updatePath("add", true);
    const oldBlock = readFileSync(f.rc, "utf8");
    writeCliInstallSettings(f.settingsFile, {
      pathDirectory: join(f.root, "custom")
    });
    const { store, confirm } = f.bridge(f.manager(app), confirmDialog(false));
    await store.installCli();
    const detail = confirm.mock.calls[0]?.[0].detail;
    expect(detail).toContain(
      `Remove any unchanged Koed-managed PATH block for ${join(f.root, "custom")}`
    );
    expect(detail).toContain(f.rc);
    expect(readFileSync(f.rc, "utf8")).toBe(oldBlock);
    confirm.mockResolvedValue(true);
    await store.installCli();
    expect(store.snapshot().cli.stage).toBe("ready");
    const updated = readFileSync(f.rc, "utf8");
    expect(updated).toContain(join(f.root, ".local/bin"));
    expect(updated).not.toContain(join(f.root, "custom"));
  });

  it("rejects separate renderer PATH additions and renderer-supplied destinations", async () => {
    const f = fixture();
    const { invoke, confirm } = f.bridge(f.manager(join(f.root, "app")));
    await expect(
      invoke({ operation: "path-update", operationKind: "add", consent: true })
    ).rejects.toThrow(/install/i);
    await expect(
      invoke({
        operation: "launcher-install",
        consent: true,
        destination: f.destination
      })
    ).rejects.toThrow(/destination/i);
    await expect(
      invoke({ operation: "launcher-install", consent: false })
    ).rejects.toThrow(/explicit consent/i);
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(f.settingsFile)).toBe(false);
  });

  it("rejects changed Bash login-file selection while consent is open", async () => {
    const f = fixture();
    vi.stubEnv("SHELL", "/bin/bash");
    const login = join(f.root, ".bash_login");
    writeFileSync(login, "# existing\n");
    const confirm = confirmDialog().mockImplementation(async () => {
      writeFileSync(join(f.root, ".bash_profile"), "# new preference\n");
      return true;
    });
    const { store } = f.bridge(f.manager(join(f.root, "app")), confirm);
    await store.installCli();
    expect(store.snapshot().cli.message).toMatch(
      /shell startup files changed/i
    );
    expect(existsSync(f.standard)).toBe(false);
    expect(existsSync(f.settingsFile)).toBe(false);
    expect(existsSync(join(f.root, ".bashrc"))).toBe(false);
    expect(readFileSync(login, "utf8")).toBe("# existing\n");
  });

  it("exposes pending matching launcher after restart and finalizes it on retry", async () => {
    const f = fixture();
    const app = join(f.root, "app");
    await expect(
      f
        .manager(app, true)
        .launcher("install", { consent: true, destination: f.destination })
    ).rejects.toThrow("final save failed");
    const { store, confirm } = f.bridge(f.manager(app));
    await store.refresh();
    expect(store.snapshot().launcher).toMatchObject({
      pendingInstallation: true,
      pathVisible: true
    });
    expect(store.snapshot().cli.message).toMatch(/incomplete/i);
    await store.installCli();
    expect(confirm.mock.calls[0]?.[0].detail).toContain(
      `Launcher: ${f.destination}`
    );
    expect(
      readCliInstallSettings(f.settingsFile).pendingDestination
    ).toBeUndefined();
    expect(store.snapshot().cli.stage).toBe("ready");
  });

  it("does not declare ready if the CLI target disappears during PATH setup", async () => {
    const f = fixture();
    const { store } = f.bridge(
      f.manager(join(f.root, "app"), false, () => rmSync(f.cliPath))
    );
    await store.installCli();
    expect(store.snapshot().cli.stage).toBe("failed");
    expect(store.snapshot().launcher?.target).toBe("missing");
  });

  it("preserves saved location on Cancel, recovers there after Desktop moves, and keeps it on removal", async () => {
    const f = fixture();
    const old = join(f.root, "old");
    const app = join(f.root, "new");
    await f
      .manager(old)
      .launcher("install", { consent: true, destination: f.destination });
    const before = readFileSync(f.destination, "utf8");
    const manager = f.manager(app);
    const { store, confirm } = f.bridge(manager, confirmDialog(false));
    const next = join(f.root, "other", "koed");
    await expect(
      manager.launcher("install", { consent: true, destination: next })
    ).rejects.toThrow(/recover.*existing.*location.*remove/i);
    await store.installCli();
    const detail = confirm.mock.calls[0]?.[0].detail;
    expect(detail).toContain(`Launcher: ${f.destination}`);
    expect(detail).toContain(`PATH directory: ${join(f.root, "custom")}`);
    expect(readFileSync(f.destination, "utf8")).toBe(before);
    expect(existsSync(f.rc)).toBe(false);
    expect(
      readCliInstallSettings(f.settingsFile).pathDirectory
    ).toBeUndefined();
    confirm.mockResolvedValue(true);
    await store.installCli();
    expect(store.snapshot().cli.stage).toBe("ready");
    expect(readFileSync(f.destination, "utf8")).toContain(join(app, "Koed"));
    await store.removeCli();
    expect(existsSync(f.destination)).toBe(false);
    await store.installCli();
    expect(
      readCliInstallSettings(f.settingsFile).installedLauncher?.destination
    ).toBe(f.destination);
    expect(existsSync(next)).toBe(false);
  });

  it.each(["unrelated", "edited"])(
    "preserves an %s destination conflict and does not edit PATH",
    async (kind) => {
      const f = fixture();
      let destination = f.standard;
      let contents = "# unrelated\n";
      if (kind === "edited") {
        destination = f.destination;
        await f
          .manager(join(f.root, "old"))
          .launcher("install", { consent: true, destination });
        contents = `${readFileSync(destination, "utf8")}# user edit\n`;
      } else mkdirSync(join(f.root, ".local/bin"), { recursive: true });
      writeFileSync(destination, contents);
      const { store } = f.bridge(f.manager(join(f.root, "new")));
      await store.installCli();
      expect(store.snapshot().cli.message).toMatch(/conflict/i);
      expect(readFileSync(destination, "utf8")).toBe(contents);
      expect(existsSync(f.rc)).toBe(false);
    }
  );
});
