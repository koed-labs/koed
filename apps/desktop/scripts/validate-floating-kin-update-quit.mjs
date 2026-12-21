import assert from "node:assert/strict";
import console from "node:console";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";
import { app, autoUpdater, BrowserWindow } from "electron";
import { createFloatingKinWindow } from "../dist-electron/window/floating-kin-window.js";

// Use real macOS BrowserWindows and Electron's native close-all path. No feed
// is configured: the updater only reports its no-update error once all
// windows actually close. Nothing is staged or installed by this test.
const appDir = dirname(fileURLToPath(import.meta.url));
const scratch = join(appDir, "../../../scratch");
mkdirSync(scratch, { recursive: true });
const userData = mkdtempSync(join(scratch, "kin-update-quit-"));
app.setPath("userData", userData);
app.once("quit", () => rmSync(userData, { recursive: true, force: true }));

const url = "data:text/html,Koed";
const run = async () => {
  await app.whenReady();
  const desktop = new BrowserWindow({ show: false });
  await desktop.loadURL(url);
  const overlay = createFloatingKinWindow({
    appDir: join(appDir, "../dist-electron"),
    url,
    onDismiss: () => {}
  });
  overlay.setEnabled(true);
  const panel = overlay.getWindow();
  assert.ok(panel);
  overlay.setSuspended(true);
  assert.ok(panel.isDestroyed(), "An existing panel closes before native quit");
  overlay.setSuspended(false);
  assert.ok(
    overlay.getWindow(),
    "Floating Kin can return after a handoff error"
  );
  overlay.setVisible(false, 0);
  // As in Desktop, closing the main window requests that Kin float. If this
  // opens a panel now, it won't be in Electron's snapshot of windows to close.
  desktop.once("closed", () => overlay.setVisible(true, 1));
  const closed = once(desktop, "closed");
  const nativeError = new Promise((resolve) =>
    autoUpdater.once("error", resolve)
  );
  overlay.setSuspended(true);
  autoUpdater.quitAndInstall();
  await closed;
  assert.equal(
    BrowserWindow.getAllWindows().length,
    0,
    "Floating Kin must not reopen during the native update quit"
  );
  assert.match((await nativeError).message, /No update available/);
  overlay.dispose();
};

const watchdog = setTimeout(() => {
  console.error("Timed out waiting for Electron to complete the update quit");
  app.exit(1);
}, 5_000);
void run().then(
  () => {
    clearTimeout(watchdog);
    console.log("Floating Kin does not block the native update quit.");
    app.exit(0);
  },
  (error) => {
    clearTimeout(watchdog);
    console.error(error);
    app.exit(1);
  }
);
