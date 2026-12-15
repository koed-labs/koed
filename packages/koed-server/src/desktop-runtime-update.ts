import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, resolve } from "node:path";
import {
  readPrivateDesktopRecord,
  writePrivateDesktopRecord
} from "./desktop-daemon.js";
import { withFileLock } from "./file-lock.js";
import { assertDirectoryChain } from "./generation-lifecycle.js";
import type { KoedServerPaths } from "./paths.js";

export type DesktopUpdateResume = "desktop" | "daemon" | "stopped";
export type DesktopUpdateInstallation = {
  resourcesPath: string;
  productVersion: string;
};
export type DesktopUpdateReservation = {
  id: string;
  home: string;
  source: string;
  target: string;
  signingTeam: string;
  resume: DesktopUpdateResume;
  handoff?: "requested" | "confirmed";
  bootSession?: string;
  nativeStage?: string;
  replacementVersion?: string;
  stopEpoch?: string;
  stopAccepted?: true;
};

export class DesktopUpdateRecoveryError extends Error {
  constructor(target: string) {
    super(
      `Open Koed Desktop v${target} from Applications to resume local services. If the update is still interrupted, restart your Mac. Then, if needed, install v${target} or a newer stable release from its official macOS disk image at the same Applications path.`
    );
    this.name = "DesktopUpdateRecoveryError";
  }
}

const blocked = () =>
  new Error(
    "A Koed Desktop update is reserving local services. Open Koed Desktop from Applications to continue."
  );
const version = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const idPattern = /^[a-f0-9-]{36}$/;
const signingTeamPattern = /^[A-Z0-9]{10}$/;
const nativeStagePattern = /^update\.[a-zA-Z0-9]{7}$/;
const bootSessionPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const compareVersions = (a: string, b: string) => {
  const right = b.split(".").map(Number);
  for (const [index, value] of a.split(".").map(Number).entries()) {
    const difference = value - right[index]!;
    if (difference) return difference;
  }
  return 0;
};
const validReplacementVersion = (value: string, minimum: string) =>
  version.test(value) && compareVersions(value, minimum) >= 0;

const parseReservation = (
  value: unknown
): DesktopUpdateReservation | undefined => {
  if (value === undefined) return undefined;
  const item = value as Partial<DesktopUpdateReservation> | null;
  if (
    !item ||
    typeof item.id !== "string" ||
    !idPattern.test(item.id) ||
    typeof item.home !== "string" ||
    typeof item.source !== "string" ||
    !version.test(item.source) ||
    typeof item.target !== "string" ||
    !version.test(item.target) ||
    typeof item.signingTeam !== "string" ||
    !signingTeamPattern.test(item.signingTeam) ||
    !(
      item.resume === "desktop" ||
      item.resume === "daemon" ||
      item.resume === "stopped"
    ) ||
    "armed" in item ||
    (item.handoff !== undefined &&
      item.handoff !== "requested" &&
      item.handoff !== "confirmed") ||
    (item.handoff === undefined
      ? item.bootSession !== undefined
      : typeof item.bootSession !== "string" ||
        !bootSessionPattern.test(item.bootSession)) ||
    (item.nativeStage !== undefined &&
      (item.handoff !== "confirmed" ||
        typeof item.nativeStage !== "string" ||
        !nativeStagePattern.test(item.nativeStage))) ||
    (item.replacementVersion !== undefined &&
      (typeof item.replacementVersion !== "string" ||
        !validReplacementVersion(item.replacementVersion, item.target))) ||
    (item.stopEpoch !== undefined &&
      (typeof item.stopEpoch !== "string" || item.resume === "stopped")) ||
    (item.stopAccepted !== undefined &&
      (item.stopAccepted !== true ||
        !item.stopEpoch ||
        item.resume !== "daemon"))
  )
    throw blocked();
  return {
    id: item.id,
    home: item.home,
    source: item.source,
    target: item.target,
    signingTeam: item.signingTeam,
    resume: item.resume,
    ...(item.handoff
      ? { handoff: item.handoff, bootSession: item.bootSession }
      : {}),
    ...(item.nativeStage ? { nativeStage: item.nativeStage } : {}),
    ...(item.replacementVersion
      ? { replacementVersion: item.replacementVersion }
      : {}),
    ...(item.stopEpoch ? { stopEpoch: item.stopEpoch } : {}),
    ...(item.stopAccepted ? { stopAccepted: true } : {})
  };
};

const homeRecord = (paths: KoedServerPaths) =>
  resolve(paths.runDir, "desktop-update-reservation.json");
const cleanExitRecord = (paths: KoedServerPaths) =>
  resolve(paths.runDir, "desktop-update-clean-exit.json");

const readMacBootSession = () => {
  try {
    return execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 1024
    }).trim();
  } catch {
    return undefined;
  }
};

export function createDesktopRuntimeUpdateGate(
  directory: string,
  readBootSession: () => string | undefined = readMacBootSession
) {
  const bootSession = () => {
    const boot = readBootSession();
    return boot && bootSessionPattern.test(boot)
      ? boot.toLowerCase()
      : undefined;
  };
  const installationRecord = (installation: DesktopUpdateInstallation) =>
    resolve(
      directory,
      `${createHash("sha256").update(resolve(installation.resourcesPath)).digest("hex")}.json`
    );
  const withHome = <T>(paths: KoedServerPaths, action: () => T): T => {
    assertDirectoryChain(paths.koedHome, paths.runDir);
    return withFileLock(homeRecord(paths), action);
  };
  // Lock ordering is the same for reserving and for publishing supervisor ownership.
  const withInstallAndHome = <T>(
    paths: KoedServerPaths,
    installation: DesktopUpdateInstallation,
    action: (path: string) => T
  ): T => {
    assertDirectoryChain(directory, directory);
    const path = installationRecord(installation);
    return withFileLock(path, () => withHome(paths, () => action(path)));
  };
  const read = (path: string) =>
    parseReservation(readPrivateDesktopRecord(path));
  const hasCleanExit = (paths: KoedServerPaths, id: string) => {
    const receipt = readPrivateDesktopRecord(cleanExitRecord(paths)) as
      | { id?: unknown }
      | null
      | undefined;
    return receipt?.id === id;
  };
  const homeReservation = (paths: KoedServerPaths) => {
    const marker = readPrivateDesktopRecord(homeRecord(paths)) as
      | { record?: unknown; id?: unknown }
      | null
      | undefined;
    if (marker === undefined) return undefined;
    if (
      typeof marker?.record !== "string" ||
      !/^[a-f0-9]{64}\.json$/.test(marker.record) ||
      typeof marker.id !== "string" ||
      !idPattern.test(marker.id)
    )
      throw blocked();
    const path = resolve(directory, marker.record);
    const reservation = read(path);
    // A crash before creating or after removing the authoritative record
    // leaves only a routing pointer. It cannot reserve anything by itself.
    if (!reservation || reservation.id !== marker.id) return undefined;
    if (reservation.home !== paths.koedHome) throw blocked();
    return { path, reservation };
  };
  const match = (paths: KoedServerPaths, path: string) => {
    const home = homeReservation(paths);
    const reservation = read(path);
    if (
      home?.path !== (reservation ? path : undefined) ||
      home?.reservation.id !== reservation?.id
    )
      throw blocked();
    return reservation;
  };
  const reserve = (
    paths: KoedServerPaths,
    installation: DesktopUpdateInstallation,
    target: string,
    resume: DesktopUpdateResume,
    signingTeam: string
  ) =>
    withInstallAndHome(paths, installation, (path) => {
      const source = installation.productVersion;
      if (
        match(paths, path) ||
        !version.test(source) ||
        !version.test(target) ||
        !signingTeamPattern.test(signingTeam) ||
        compareVersions(target, source) <= 0
      )
        throw blocked();
      const reservation: DesktopUpdateReservation = {
        id: randomUUID(),
        home: paths.koedHome,
        source,
        target,
        signingTeam,
        resume
      };
      writePrivateDesktopRecord(homeRecord(paths), {
        id: reservation.id,
        record: basename(path)
      });
      writePrivateDesktopRecord(path, reservation);
      return reservation;
    });
  const update = (
    paths: KoedServerPaths,
    installation: DesktopUpdateInstallation,
    id: string,
    change: (value: DesktopUpdateReservation) => DesktopUpdateReservation
  ) =>
    withInstallAndHome(paths, installation, (path) => {
      const reservation = match(paths, path);
      if (
        !reservation ||
        reservation.id !== id ||
        reservation.source !== installation.productVersion ||
        reservation.handoff ||
        reservation.replacementVersion
      )
        throw blocked();
      writePrivateDesktopRecord(path, change(reservation));
    });
  return {
    reserve,
    assertAvailable(installation: DesktopUpdateInstallation) {
      if (read(installationRecord(installation))) throw blocked();
    },
    claim<T>(
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation | undefined,
      id: string | undefined,
      action: () => T
    ): T {
      if (!installation)
        return withHome(paths, () => {
          if (homeReservation(paths) || id !== undefined) throw blocked();
          return action();
        });
      return withInstallAndHome(paths, installation, (path) => {
        const reservation = match(paths, path);
        if (
          reservation
            ? reservation.id !== id ||
              reservation.replacementVersion !== installation.productVersion ||
              reservation.resume === "stopped"
            : id !== undefined
        )
          throw blocked();
        return action();
      });
    },
    replacement(
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation
    ) {
      return withInstallAndHome(paths, installation, (path) => {
        const reservation = match(paths, path);
        if (!reservation) return undefined;
        const next = installation.productVersion;
        if (reservation.handoff) {
          if (!validReplacementVersion(next, reservation.target))
            throw new DesktopUpdateRecoveryError(reservation.target);
        } else if (
          (reservation.replacementVersion || next !== reservation.source) &&
          !validReplacementVersion(
            next,
            reservation.replacementVersion ?? reservation.target
          )
        )
          throw blocked();
        return reservation;
      });
    },
    arm: (
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation,
      id: string
    ) =>
      update(paths, installation, id, (value) => {
        const boot = bootSession();
        if (!boot) throw blocked();
        return { ...value, handoff: "requested", bootSession: boot };
      }),
    confirmHandoff(
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation,
      id: string,
      nativeStage?: string
    ) {
      withInstallAndHome(paths, installation, (path) => {
        const value = match(paths, path);
        if (
          !value ||
          value.id !== id ||
          value.source !== installation.productVersion ||
          value.handoff !== "requested"
        )
          throw blocked();
        if (nativeStage !== undefined && !nativeStagePattern.test(nativeStage))
          throw blocked();
        writePrivateDesktopRecord(path, {
          ...value,
          handoff: "confirmed",
          nativeStage
        });
      });
    },
    authorizeManualReplacement(
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation,
      id: string,
      confirmReleased: (epoch?: string) => void
    ) {
      withInstallAndHome(paths, installation, (path) => {
        const value = match(paths, path);
        const next = installation.productVersion;
        if (
          !value ||
          value.id !== id ||
          value.handoff ||
          !validReplacementVersion(
            next,
            value.replacementVersion ?? value.target
          )
        )
          throw blocked();
        confirmReleased(value.stopEpoch);
        writePrivateDesktopRecord(path, { ...value, replacementVersion: next });
      });
    },
    authorizeReplacement(
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation,
      id: string,
      nativeFinished: boolean
    ) {
      withInstallAndHome(paths, installation, (path) => {
        const value = match(paths, path);
        const next = installation.productVersion;
        if (
          !value?.handoff ||
          value.id !== id ||
          !validReplacementVersion(next, value.target)
        )
          throw blocked();
        if (value.replacementVersion === next) return;
        const boot = bootSession();
        // ShipIt is submitted dynamically to launchd, not registered on disk.
        // A new boot retires that submission, including the privileged domain.
        if (
          !(boot && boot !== value.bootSession) &&
          !(
            value.handoff === "confirmed" &&
            value.nativeStage &&
            next === value.target &&
            nativeFinished
          )
        )
          throw new DesktopUpdateRecoveryError(value.target);
        writePrivateDesktopRecord(path, { ...value, replacementVersion: next });
      });
    },
    requestStop: (
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation,
      id: string,
      epoch: string
    ) =>
      update(paths, installation, id, (value) => {
        if (value.resume === "stopped" || value.stopEpoch || !epoch)
          throw blocked();
        return { ...value, stopEpoch: epoch };
      }),
    acceptMaintenanceRequest(
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation,
      epoch: string
    ) {
      const path = installationRecord(installation);
      const value = read(path);
      if (
        value?.home !== paths.koedHome ||
        value.resume !== "daemon" ||
        value.stopEpoch !== epoch ||
        value.source !== installation.productVersion ||
        value.handoff ||
        value.replacementVersion
      )
        return undefined;
      return withInstallAndHome(paths, installation, (lockedPath) => {
        const reservation = match(paths, lockedPath);
        if (
          reservation?.id !== value.id ||
          reservation.handoff ||
          reservation.replacementVersion ||
          reservation.stopAccepted
        )
          return undefined;
        writePrivateDesktopRecord(lockedPath, {
          ...reservation,
          stopAccepted: true
        });
        return reservation.id;
      });
    },
    finish(
      paths: KoedServerPaths,
      installation: DesktopUpdateInstallation,
      id: string,
      action: "cancel" | "complete",
      confirmStopped?: (epoch: string) => void
    ): boolean {
      return withInstallAndHome(paths, installation, (path) => {
        const reservation = match(paths, path);
        if (
          !reservation ||
          reservation.id !== id ||
          (action === "cancel"
            ? !!reservation.handoff ||
              !!reservation.replacementVersion ||
              reservation.source !== installation.productVersion
            : reservation.replacementVersion !== installation.productVersion)
        )
          throw blocked();
        const stopped =
          action === "cancel" &&
          (reservation.stopAccepted === true ||
            (reservation.resume === "desktop" && !!reservation.stopEpoch));
        if (stopped) {
          // Cancellation only restores the source. Native install preparation
          // still requires a clean-exit receipt from the daemon itself.
          if (!reservation.stopEpoch || !confirmStopped) throw blocked();
          confirmStopped(reservation.stopEpoch);
        }
        rmSync(path);
        return stopped;
      });
    },
    noteCleanExit(paths: KoedServerPaths, id: string) {
      writePrivateDesktopRecord(cleanExitRecord(paths), { id });
    },
    hasCleanExit
  };
}

let macGate: ReturnType<typeof createDesktopRuntimeUpdateGate> | undefined;
export const getMacDesktopRuntimeUpdateGate = () =>
  (macGate ??= createDesktopRuntimeUpdateGate(
    resolve(
      realpathSync.native(userInfo().homedir),
      "Library/Application Support/Koed/Runtime Updates"
    )
  ));
