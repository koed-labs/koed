import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { z } from "zod";
import { activateExplicitWindowsDesktopProfile } from "./windows-desktop-profile-activation-internal.js";
import { reopenWindowsPrivateHome } from "./windows-private-home-internal.js";
import {
  createWindowsPrivateHomeNativeBinding,
  type WindowsPrivateHomeNative,
  type WindowsPrivateHomeDpapi
} from "./windows-private-home-native-internal.js";

const unavailable = () => new Error("Windows Desktop profile unavailable.");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const desktopSlot = "desktop";

// The running executable and this module must belong to the same installation.
// No launch argument, environment variable or profile names a native file.
export function installedWindowsAddons() {
  const resources = resolve(
    realpathSync.native(process.execPath),
    "../resources"
  );
  const archive = resolve(resources, "app.asar");
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    process.versions.electron !== "45.2.3" ||
    (import.meta.dirname !==
      resolve(archive, "node_modules/@koed-labs/shared/dist") &&
      import.meta.dirname !==
        resolve(
          resources,
          "koed-runtime/node_modules/@koed-labs/shared/dist"
        )) ||
    realpathSync.native(process.execPath) !== resolve(resources, "../Koed.exe")
  )
    throw new Error("Windows native bindings require the installed Desktop.");
  const pins = z
    .strictObject({
      schemaVersion: z.literal(1),
      electronVersion: z.literal(process.versions.electron),
      manifestSha256: digest,
      readerSha256: digest,
      heldRootSha256: digest,
      dpapiSha256: digest,
      captureHookSha256: digest,
      cliLauncherSha256: digest
    })
    .parse(
      JSON.parse(
        readFileSync(resolve(archive, "windows-desktop-build.json"), "utf8")
      )
    );
  const verifiedPath = (name: string, expected: string): string => {
    const path = resolve(resources, "windows-native", name);
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      !stat.size ||
      stat.size > 4 * 1024 * 1024 ||
      realpathSync.native(path) !== path ||
      createHash("sha256").update(readFileSync(path)).digest("hex") !== expected
    )
      throw new Error("Windows Desktop build identity mismatch.");
    return path;
  };
  const load = (
    name: "desktop-bundle" | "held-root" | "dpapi",
    expected: string
  ): unknown =>
    createRequire(import.meta.url)(verifiedPath(name + ".node", expected));
  return {
    resources,
    manifestSha256: pins.manifestSha256,
    captureHookLauncher: (): string =>
      verifiedPath("koed-capture-hook.exe", pins.captureHookSha256),
    cliLauncher: (): string =>
      verifiedPath("bin/koed.exe", pins.cliLauncherSha256),
    reader: () => load("desktop-bundle", pins.readerSha256),
    binding: (slot: string) =>
      createWindowsPrivateHomeNativeBinding(
        load("held-root", pins.heldRootSha256) as WindowsPrivateHomeNative,
        load("dpapi", pins.dpapiSha256) as WindowsPrivateHomeDpapi,
        slot
      )
  };
}

export function installedWindowsProfileRequest(
  launch: Pick<NodeJS.Process, "argv">,
  environment: NodeJS.ProcessEnv
) {
  if (
    launch.argv.includes("--koed-private-smoke") ||
    environment.KOED_WINDOWS_DEV_PROFILE !== undefined ||
    environment.KOED_WINDOWS_DESKTOP_SLOT !== undefined
  )
    throw unavailable();
  // Only a direct launch may ask to create a profile. In particular, startup
  // tasks and protocol handlers may only open an existing installation.
  return {
    slot: desktopSlot,
    kind: launch.argv.length === 1 ? "launch-independent" : "reopen-independent"
  } as const;
}

export function prepareInstalledWindowsDesktop(
  app: Parameters<typeof activateExplicitWindowsDesktopProfile>[0]["app"] & {
    isPackaged: boolean;
    isReady(): boolean;
    commandLine: { hasSwitch(name: string): boolean };
  },
  launch: Pick<NodeJS.Process, "argv" | "env">
) {
  if (process.platform !== "win32" || !app.isPackaged) return;
  if (app.isReady() || app.commandLine.hasSwitch("user-data-dir"))
    throw unavailable();
  const request = installedWindowsProfileRequest(launch, launch.env);
  const environment: NodeJS.ProcessEnv = {
    ...launch.env,
    KOED_WINDOWS_DESKTOP_SLOT: request.slot
  };
  const result = activateExplicitWindowsDesktopProfile({
    app,
    platform: process.platform,
    environment,
    userDataOverride: "absent",
    request,
    bindingForSlot: (slot) => installedWindowsAddons().binding(slot)
  });
  if (result.kind === "preserve-existing") throw unavailable();
  return result;
}

// The console launcher has no Desktop parent to supply a home. Use the
// committed binding, never a shell's KOED_HOME or a guessed directory.
export function reopenInstalledWindowsCli(
  environment: NodeJS.ProcessEnv,
  args: readonly string[]
) {
  if (
    process.platform !== "win32" ||
    environment.KOED_WINDOWS_DESKTOP_CLI === undefined
  )
    return reopenInstalledWindowsServer(environment);
  if (
    environment.KOED_WINDOWS_DESKTOP_CLI !== "1" ||
    environment.KOED_HOME !== undefined
  )
    throw unavailable();
  delete environment.KOED_WINDOWS_DESKTOP_CLI;
  const addons = installedWindowsAddons();
  addons.cliLauncher();
  if (
    args.length === 0 ||
    (args.length === 1 &&
      ["--version", "-V", "--help", "-h", "help"].includes(args[0] ?? ""))
  )
    return;
  const slot = environment.KOED_WINDOWS_DESKTOP_SLOT ?? desktopSlot;
  if (slot !== desktopSlot) throw unavailable();
  const binding = addons.binding(slot);
  if (binding.rootAbsent?.())
    throw new Error(
      "Open Koed Desktop to finish setting up this Windows profile first."
    );
  const lease = reopenWindowsPrivateHome(binding);
  process.once("exit", () => lease.close());
  environment.KOED_WINDOWS_DESKTOP_SLOT = slot;
  environment.KOED_HOME = lease.koedHome;
}

// Only Desktop creates profiles. Its child CLI and supervisor processes must
// independently reopen the same committed home for their own transactions.
export function reopenInstalledWindowsServer(environment: NodeJS.ProcessEnv) {
  if (process.platform !== "win32") return;
  const slot = environment.KOED_WINDOWS_DESKTOP_SLOT;
  if (slot === undefined) return;
  if (slot !== desktopSlot || !environment.KOED_HOME) throw unavailable();
  const lease = reopenWindowsPrivateHome(
    installedWindowsAddons().binding(slot)
  );
  if (lease.koedHome !== environment.KOED_HOME) {
    lease.close();
    throw unavailable();
  }
  process.once("exit", () => lease.close());
}
