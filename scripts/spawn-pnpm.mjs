import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

export const spawnPnpm = (args, options) => {
  const entry = options?.env?.npm_execpath ?? process.env.npm_execpath;
  if (
    process.platform === "win32" &&
    entry &&
    isAbsolute(entry) &&
    ["pnpm.cjs", "pnpm.mjs"].includes(basename(entry).toLowerCase()) &&
    existsSync(entry)
  ) {
    return spawnSync(process.execPath, [entry, ...args], options);
  }
  return spawnSync("pnpm", args, options);
};
