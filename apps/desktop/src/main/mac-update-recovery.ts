import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const bundleId = "ai.koed.desktop";
const label = `${bundleId}.ShipIt`;
const stagePattern = /^update\.[a-zA-Z0-9]{7}$/;
const run = promisify(execFile);
const limits = {
  encoding: "utf8",
  env: { LC_ALL: "C" },
  timeout: 2_000,
  maxBuffer: 64 * 1024
} as const;
const printJob = (domain: string) =>
  run("/bin/launchctl", ["print", `${domain}/${label}`], limits);
type ShipItPaths = { cachePath: string; resourcesPath: string };

function readShipItRequest({ cachePath, resourcesPath }: ShipItPaths) {
  // Electron 45.2.3 pins Squirrel fffea30. This is a JSON request despite
  // its extension. An unfamiliar or missing request requires reboot recovery.
  const cache = realpathSync.native(resolve(cachePath, label));
  const state = resolve(cache, "ShipItState.plist");
  const stat = lstatSync(state);
  if (!stat.isFile() || stat.size > 8192) return;
  const request = JSON.parse(readFileSync(state, "utf8"));
  if (request.bundleIdentifier !== bundleId) return;
  const installed = realpathSync.native(resolve(resourcesPath, "../.."));
  if (resolve(fileURLToPath(request.targetBundleURL)) !== installed) return;
  const staged = resolve(fileURLToPath(request.updateBundleURL));
  const stage = basename(dirname(staged));
  if (
    basename(staged) !== "Koed.app" ||
    dirname(dirname(staged)) !== cache ||
    !stagePattern.test(stage)
  )
    return;
  return { state, stage, staged };
}

export function readMacUpdateStage(paths: ShipItPaths): string | undefined {
  try {
    const request = readShipItRequest(paths);
    if (request && lstatSync(request.staged).isDirectory())
      return request.stage;
  } catch {
    // Do not guess which request was staged.
  }
}

const stageWasConsumed = (
  request: NonNullable<ReturnType<typeof readShipItRequest>>
) => {
  try {
    lstatSync(request.staged);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

async function noUserRollback() {
  // ShipIt consults this exact current-user/current-host key before even
  // checking the staged bundle. A system job uses another user's preferences.
  try {
    await run(
      "/usr/bin/defaults",
      ["-currentHost", "read", label, "SQRLInstallerOwnedBundle"],
      limits
    );
    return false;
  } catch (error) {
    const failure = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: string;
    };
    return (
      failure.code === 1 &&
      failure.stdout === "" &&
      (failure.stderr?.endsWith(`Domain '${label}' not found.\n`) === true ||
        failure.stderr?.endsWith(
          `Could not find key 'SQRLInstallerOwnedBundle' in domain '${label}'.\n`
        ) === true ||
        failure.stderr?.endsWith(
          `The domain/default pair of (${label}, SQRLInstallerOwnedBundle) does not exist\n`
        ) === true)
    );
  }
}

export async function verifyMacUpdateFinished(
  paths: ShipItPaths,
  stage: string,
  evidence = { jobsIdle: verifyShipItJobsIdle, noRollback: noUserRollback }
): Promise<boolean> {
  try {
    const request = readShipItRequest(paths);
    if (!request || request.stage !== stage || !stageWasConsumed(request))
      return false;
    if (
      !(await evidence.jobsIdle(paths.resourcesPath, request.state)) ||
      !(await evidence.noRollback())
    )
      return false;
    const latest = readShipItRequest(paths);
    return latest?.staged === request.staged && stageWasConsumed(latest);
  } catch {
    return false;
  }
}

export async function verifyShipItJobsIdle(
  resourcesPath: string,
  state: string,
  uid = process.getuid?.(),
  inspect: (
    domain: string
  ) => Promise<{ stdout: string; stderr: string }> = printJob
): Promise<boolean> {
  if (uid === undefined) return false;
  const domains = [`gui/${uid}`, `user/${uid}`, "system"];
  const framework = resolve(resourcesPath, "../Frameworks/Squirrel.framework");
  const helpers = [
    "Resources",
    "Versions/A/Resources",
    "Versions/Current/Resources"
  ].map((part) => `\tprogram = ${resolve(framework, part, "ShipIt")}`);
  const results = await Promise.all(
    domains.map(async (domain) => {
      try {
        const { stdout, stderr } = await inspect(domain);
        const lines = stdout.split("\n");
        return domain !== "system" &&
          !stderr.trim() &&
          domains
            .slice(0, 2)
            .some((name) => stdout.startsWith(`${name}/${label} = {\n`)) &&
          lines.some((line) => helpers.includes(line)) &&
          lines.includes(`\t\t${state}`) &&
          lines.includes("\tstate = not running") &&
          lines.includes("\tactive count = 0")
          ? "idle"
          : "unknown";
      } catch (error) {
        const failure = error as {
          code?: unknown;
          stdout?: unknown;
          stderr?: unknown;
        } | null;
        const expectedDomain =
          domain === "system"
            ? "system"
            : domain === `gui/${uid}`
              ? `user gui: ${uid}`
              : `uid: ${uid}`;
        return failure?.code === 113 &&
          failure.stdout === "" &&
          failure.stderr ===
            `Bad request.\nCould not find service "${label}" in domain for ${expectedDomain}\n`
          ? "absent"
          : "unknown";
      }
    })
  );
  return results.includes("idle") && !results.includes("unknown");
}
