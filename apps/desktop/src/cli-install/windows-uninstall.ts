import { dirname, join } from "node:path";
import { windowsUserPath } from "./windows-path.js";

// NSIS runs this entry point with the installed Electron executable in Node mode.
await windowsUserPath(
  "remove",
  join(dirname(process.execPath), "resources", "windows-native", "bin")
);
