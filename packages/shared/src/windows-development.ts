import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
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

const unavailable = () => new Error("Windows development profile unavailable.");

// Only for a trusted source checkout. These are different native binaries:
// loading the Node build in Electron can terminate the entire process.
function developmentBinding(slot: string, target: "electron" | "node") {
  const workspace = resolve(import.meta.dirname, "../../..");
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    process.env.KOED_PACKAGED_DESKTOP === "1" ||
    (target === "electron"
      ? process.versions.electron !== "45.2.3"
      : process.versions.electron !== undefined ||
        process.versions.node !== "24.13.1") ||
    resolve(workspace, "packages/shared/dist") !== import.meta.dirname ||
    !lstatSync(resolve(workspace, "pnpm-workspace.yaml")).isFile()
  )
    throw unavailable();
  const directory = resolve(workspace, "scratch/windows-native", target);
  const digest = z.string().regex(/^[a-f0-9]{64}$/);
  const pins = z
    .strictObject({
      target: z.literal(target),
      version: z.literal(process.versions.electron ?? process.versions.node),
      "held-root": digest,
      dpapi: digest
    })
    .parse(JSON.parse(readFileSync(resolve(directory, "build.json"), "utf8")));
  const load = (name: "held-root" | "dpapi"): unknown => {
    const path = resolve(directory, name + ".node");
    if (
      !lstatSync(path).isFile() ||
      createHash("sha256").update(readFileSync(path)).digest("hex") !==
        pins[name]
    )
      throw unavailable();
    return createRequire(import.meta.url)(path);
  };
  return createWindowsPrivateHomeNativeBinding(
    load("held-root") as WindowsPrivateHomeNative,
    load("dpapi") as WindowsPrivateHomeDpapi,
    slot
  );
}

export function windowsDevelopmentRequest(value: string) {
  const match = /^(fresh|reopen):([a-z0-9-]{1,32})$/.exec(value);
  if (!match?.[2]) throw unavailable();
  const kind =
    match[1] === "fresh" ? "fresh-independent" : "reopen-independent";
  return { kind, slot: match[2] } as const;
}

export function prepareWindowsDevelopmentDesktop(
  app: Parameters<typeof activateExplicitWindowsDesktopProfile>[0]["app"] & {
    isPackaged: boolean;
    isReady(): boolean;
    commandLine: { hasSwitch(name: string): boolean };
  },
  environment: NodeJS.ProcessEnv
) {
  const value = environment.KOED_WINDOWS_DEV_PROFILE;
  if (process.platform !== "win32" || app.isPackaged || value === undefined)
    return;
  if (app.isReady() || app.commandLine.hasSwitch("user-data-dir"))
    throw unavailable();
  const request = windowsDevelopmentRequest(value);
  const result = activateExplicitWindowsDesktopProfile({
    app,
    platform: process.platform,
    environment: {
      ...environment,
      KOED_WINDOWS_DEV_PROFILE: "reopen:" + request.slot
    },
    userDataOverride: "absent",
    request,
    bindingForSlot: (slot) => developmentBinding(slot, "electron")
  });
  if (result.kind === "preserve-existing") throw unavailable();
  return result;
}

export function reopenWindowsDevelopmentServer(
  value: string,
  home: string | undefined
) {
  const request = windowsDevelopmentRequest(value);
  if (!home || request.kind !== "reopen-independent") throw unavailable();
  const lease = reopenWindowsPrivateHome(
    developmentBinding(request.slot, "node")
  );
  if (lease.koedHome !== home) {
    lease.close();
    throw unavailable();
  }
  return lease;
}
