import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import process from "node:process";
import { withWindowsDesktopCatalog } from "./windows-desktop-components.mjs";

if (process.platform !== "win32" || process.arch !== "x64")
  throw new Error("Unsigned Windows Desktop requires native Windows x64.");
const app = resolve(import.meta.dirname, "..");
const builder = createRequire(import.meta.url).resolve(
  "electron-builder/cli.js"
);
withWindowsDesktopCatalog(app, () =>
  execFileSync(
    process.execPath,
    [
      builder,
      "--win",
      "dir",
      "--x64",
      "--publish",
      "never",
      "--config.win.signExecutable=false"
    ],
    { cwd: app, stdio: "inherit" }
  )
);
