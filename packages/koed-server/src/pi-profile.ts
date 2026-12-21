import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { withFileLock } from "./file-lock.js";

const manifestSchema = z.object({
  name: z.literal("@koed-labs/pi-integration"),
  pi: z.object({ extensions: z.array(z.string()) })
});
const settingsSchema = z.looseObject({
  packages: z.array(z.unknown()).optional()
});

function koedPackage(directory: string) {
  if (
    basename(directory) !== "pi" ||
    basename(dirname(directory)) !== "integrations"
  )
    return false;
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) {
    // A deleted development home no longer has a manifest. Only recognize
    // the standard Koed home names in this case.
    return /^\.koed(?:-dev(?:-[\w.-]+)?)?$/.test(
      basename(dirname(dirname(directory)))
    );
  }
  if (!entry.isDirectory()) return false;
  try {
    const manifest = join(directory, "package.json");
    if (!lstatSync(manifest).isFile()) return false;
    const pkg = manifestSchema.safeParse(
      JSON.parse(readFileSync(manifest, "utf8"))
    );
    return (
      pkg.success && pkg.data.pi.extensions.includes("./extensions/koed.mjs")
    );
  } catch {
    return false;
  }
}

function profileFile(environment: NodeJS.ProcessEnv) {
  const home = environment.HOME?.trim() || homedir();
  const profile =
    environment.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi/agent");
  return resolve(profile, "settings.json");
}

function plan(file: string, target: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1)
    throw new Error("Check the Pi profile settings file.");
  const before = readFileSync(file, "utf8");
  const settings = settingsSchema.parse(JSON.parse(before));
  if (!settings.packages) return;
  let found = false;
  const packages = settings.packages.filter((entry: unknown) => {
    const source =
      typeof entry === "object" && entry && "source" in entry
        ? entry.source
        : entry;
    // Pi stores local paths relative to settings.json, often without "./".
    // Never treat a package specifier or a remote URL as a local directory.
    if (
      typeof source !== "string" ||
      !source.trim() ||
      (!isAbsolute(source) &&
        /^(?:[a-z][a-z0-9+.-]*:|git@)/i.test(source.trim()))
    )
      return true;
    const directory = resolve(dirname(file), source);
    if (directory !== target) return !koedPackage(directory);
    if (found) return false;
    found = true;
    return true;
  });
  if (packages.length === settings.packages.length) return;
  return {
    before,
    found,
    after: JSON.stringify({ ...settings, packages }, null, 2) + "\n"
  };
}

export function hasStalePiPackages(
  environment: NodeJS.ProcessEnv,
  target: string
) {
  try {
    return !!plan(profileFile(environment), target);
  } catch {
    return false;
  }
}

// Only retire old registrations after Pi has installed and listed the new
// package and Koed has recorded it. Never delete another home's files.
export function reconcilePiPackages(
  environment: NodeJS.ProcessEnv,
  target: string
) {
  const file = profileFile(environment);
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  withFileLock(file, () => {
    const change = plan(file, target);
    if (!change) return;
    if (!change.found)
      throw new Error("Pi did not register the current Koed package.");
    const temp = file + "." + randomUUID() + ".tmp";
    writeFileSync(temp, change.after, { flag: "wx", mode: 0o600 });
    try {
      if (readFileSync(file, "utf8") !== change.before)
        throw new Error("Pi settings changed during setup. Try again.");
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  });
}
