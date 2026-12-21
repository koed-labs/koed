import assert from "node:assert/strict";
import console from "node:console";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain } from "electron";
import { build } from "esbuild";

// This separate Electron app exercises the shipped rail, hook, bridge, IPC
// and coordinator. It cannot download, install, restart or touch real services.
async function run() {
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const scratch = join(desktop, "../../scratch/desktop-update");
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, "profile-"));
  app.setPath("userData", profile);
  const bundle = async (file, format, contents) => {
    const outfile = join(profile, file);
    await build({
      stdin: { contents, resolveDir: desktop },
      bundle: true,
      platform: "node",
      external: ["electron"],
      format,
      outfile
    });
    return outfile;
  };
  const preload = await bundle(
    "preload.cjs",
    "cjs",
    `
    import { contextBridge, ipcRenderer } from "electron";
    import { createDesktopUpdatePreloadApi } from "./src/ipc/update-preload.ts";
    contextBridge.exposeInMainWorld("koedDesktop", {
      updates: createDesktopUpdatePreloadApi((channel, value) => ipcRenderer.invoke(channel, value), ipcRenderer)
    });
  `
  );
  const main = await bundle(
    "main.mjs",
    "esm",
    `
    export { registerDesktopUpdateIpc } from "./src/ipc/update.ts";
    export { createUpdateCoordinator } from "./src/main/update-coordinator.ts";
  `
  );
  const { registerDesktopUpdateIpc, createUpdateCoordinator } = await import(
    pathToFileURL(main).href
  );
  const release = { version: "2.0.0", summary: "", inApp: true };
  const snapshot = {
    installedVersion: "1.0.0",
    status: "available",
    release,
    checkedAt: null
  };
  let downloads = 0,
    installs = 0,
    preparations = 0;
  let report;
  const verified = Promise.withResolvers();
  const controller = createUpdateCoordinator({
    discovery: {
      current: () => snapshot,
      check: async () => snapshot,
      asset: () => ({
        version: release.version,
        size: 100,
        sha256: "a".repeat(64),
        url: "https://invalid.example/test.zip"
      }),
      subscribe: () => () => {},
      dispose() {}
    },
    transport: {
      download: async (_asset, progress) => {
        downloads++;
        report = progress;
        await verified.promise;
      },
      install: async () => {
        installs++;
      },
      dispose: async () => {}
    },
    prepare: async () => {
      preparations++;
    },
    release() {},
    preparationMessage: () => "Could not prepare the update."
  });
  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 820,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
      partition: "desktop-update-smoke",
      preload
    }
  });
  // Only local validation assets are allowed in this disposable window.
  win.webContents.session.webRequest.onBeforeRequest(({ url }, callback) =>
    callback({ cancel: /^https?:/.test(url) })
  );
  const page = join(desktop, "dist-validation/v1-validation.html");
  const unregister = registerDesktopUpdateIpc({
    ipcMain,
    getMainWindow: () => win,
    allowedRendererOrigins: new Set([pathToFileURL(page).origin]),
    discovery: controller,
    download: controller.download,
    install: controller.install,
    openRelease: async () => {
      assert.fail("The in-app rail opened an external installer");
    }
  });
  const errors = [];
  win.webContents.on("console-message", (event) => {
    if (event.level === "error") errors.push(event.message);
  });
  const evaluate = (code) => win.webContents.executeJavaScript(code);
  const waitFor = async (condition) => {
    for (let tryCount = 0; tryCount < 60; tryCount++) {
      if (await evaluate(condition)) return;
      await setTimeout(50);
    }
    assert.fail(
      `Timed out waiting for ${condition}; renderer errors: ${errors.join("; ")}`
    );
  };
  const pointerClick = async (selector) => {
    const position = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const rect = el.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      return {x, y, hit: el.contains(document.elementFromPoint(x,y))};
    })()`);
    assert.ok(position.hit, `${selector} is visible and clickable`);
    for (const type of ["mouseDown", "mouseUp"])
      win.webContents.sendInputEvent({
        type,
        x: position.x,
        y: position.y,
        button: "left",
        clickCount: 1
      });
  };
  const rail = ".desktop-update-rail";
  const btn = `document.querySelector("${rail}")`;
  const capture = async (name) => {
    await evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
    );
    await writeFile(
      join(profile, `${name}.png`),
      (await win.webContents.capturePage()).toPNG()
    );
  };
  try {
    await win.loadFile(page);
    await waitFor(`${btn}?.dataset.updatePhase === "available"`);
    assert.equal(downloads, 0);
    const availableColor = await evaluate(`getComputedStyle(${btn}).color`);
    await capture("available");
    const historyTop = () =>
      evaluate(
        'document.querySelector(".sidebar-history").getBoundingClientRect().top'
      );
    const initialTop = await historyTop();
    assert.ok(
      await evaluate(`(() => {
        const notice = document.querySelector(".desktop-update-notice");
        const history = document.querySelector(".history-trigger").getBoundingClientRect();
        const rail = document.querySelector(".v1-nav-rail").getBoundingClientRect();
        const hit = document.elementFromPoint(history.x + history.width / 2, history.y + history.height / 2);
        return notice.getBoundingClientRect().left >= rail.right && notice.contains(hit);
      })()`),
      "The notice floats over History without covering the icon rail"
    );
    await pointerClick(".desktop-update-notice-close");
    await waitFor('!document.querySelector(".desktop-update-notice")');
    assert.equal(
      await historyTop(),
      initialTop,
      "Dismissing the update notice must not move the history control"
    );
    await pointerClick(".history-trigger");
    await waitFor('!!document.querySelector(".sidebar-history-popup")');
    await pointerClick(".history-trigger");
    await waitFor('!document.querySelector(".sidebar-history-popup")');
    await pointerClick('button[aria-label="Toggle sidebar"]');
    await waitFor(
      'document.querySelector("[data-slot=sidebar-trigger]").getAttribute("aria-expanded") === "false"'
    );
    await pointerClick(rail);
    await waitFor(`${btn}?.dataset.updatePhase === "downloading"`);
    assert.equal(downloads, 1);
    report(42);
    await waitFor(
      `${btn}.getAttribute("aria-label").includes("42%") && ${btn}.querySelector("circle[pathLength]")?.getAttribute("stroke-dashoffset") === "58"`
    );
    await capture("downloading");
    verified.resolve();
    await waitFor(`${btn}?.dataset.updatePhase === "ready"`);
    assert.notEqual(
      await evaluate(`getComputedStyle(${btn}).color`),
      availableColor
    );
    assert.equal(
      await evaluate(`${btn}.getAttribute("aria-label")`),
      "Restart to update Koed 2.0.0"
    );
    await capture("ready");
    assert.equal(installs, 0);
    assert.equal(preparations, 0);
    await pointerClick(rail);
    await waitFor(`${btn}?.dataset.updatePhase === "installing"`);
    assert.equal(preparations, 1);
    assert.equal(installs, 1);
    assert.deepEqual(errors, []);
    console.log(
      `Update rail smoke passed; native installation simulated. Screenshots: ${profile}`
    );
  } finally {
    verified.resolve();
    unregister();
    controller.dispose();
    win.destroy();
  }
}
run().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  }
);
