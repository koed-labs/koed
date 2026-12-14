import { mkdtempSync, rmSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveKoedServerPaths } from "./paths.js";
import {
  createDesktopRuntimeUpdateGate,
  DesktopUpdateRecoveryError
} from "./desktop-runtime-update.js";

const signingTeam = "TEAM012345";
const directories: string[] = [];
const fixture = () => {
  const root = mkdtempSync(
    resolve(realpathSync(tmpdir()), "koed-update-fence-")
  );
  directories.push(root);
  let bootSession = "11111111-1111-1111-1111-111111111111";
  const gate = createDesktopRuntimeUpdateGate(
    resolve(root, "installations"),
    () => bootSession
  );
  const reboot = () => {
    bootSession = "22222222-2222-2222-2222-222222222222";
  };
  const paths = resolveKoedServerPaths({ KOED_HOME: resolve(root, "home") });
  const other = resolveKoedServerPaths({
    KOED_HOME: resolve(root, "other-home")
  });
  const source = {
    resourcesPath: resolve(root, "Koed.app/Contents/Resources"),
    productVersion: "1.7.0"
  };
  const target = { ...source, productVersion: "1.8.0" };
  return { gate, paths, other, source, target, reboot };
};
afterEach(() =>
  directories
    .splice(0)
    .forEach((path) => rmSync(path, { recursive: true, force: true }))
);

describe("Desktop update reservation", () => {
  it("blocks outgoing packaged starts across homes and standalone claims in the reserved home", () => {
    const { gate, paths, other, source } = fixture();
    const reservation = gate.reserve(
      paths,
      source,
      "1.8.0",
      "daemon",
      signingTeam
    );
    expect(() => gate.claim(paths, source, undefined, () => true)).toThrow(
      /update/i
    );
    expect(() => gate.claim(other, source, undefined, () => true)).toThrow(
      /update/i
    );
    expect(() => gate.claim(paths, undefined, undefined, () => true)).toThrow(
      /update/i
    );
    expect(gate.claim(other, undefined, undefined, () => true)).toBe(true);
    gate.finish(paths, source, reservation.id, "cancel");
    expect(gate.claim(other, source, undefined, () => true)).toBe(true);
  });

  it("scopes a maintenance stop and cleanup receipt to one epoch and reservation", () => {
    const { gate, paths, source, target } = fixture();
    const update = gate.reserve(
      paths,
      source,
      target.productVersion,
      "daemon",
      signingTeam
    );
    expect(
      gate.acceptMaintenanceRequest(paths, source, "123:old")
    ).toBeUndefined();
    gate.requestStop(paths, source, update.id, "123:old");
    expect(
      gate.acceptMaintenanceRequest(paths, source, "123:new")
    ).toBeUndefined();
    expect(
      gate.acceptMaintenanceRequest(paths, target, "123:old")
    ).toBeUndefined();
    expect(gate.acceptMaintenanceRequest(paths, source, "123:old")).toBe(
      update.id
    );
    expect(
      gate.acceptMaintenanceRequest(paths, source, "123:old")
    ).toBeUndefined();
    expect(() => gate.finish(paths, source, update.id, "cancel")).toThrow(
      /update/i
    );
    expect(gate.hasCleanExit(paths, update.id)).toBe(false);
    gate.noteCleanExit(paths, update.id);
    expect(gate.hasCleanExit(paths, `${update.id}0`)).toBe(false);
    expect(gate.hasCleanExit(paths, update.id)).toBe(true);
    expect(() =>
      gate.finish(paths, source, update.id, "cancel", () => {
        throw new Error("Runtime not released");
      })
    ).toThrow("Runtime not released");
    expect(() => gate.claim(paths, undefined, undefined, () => true)).toThrow(
      /update/i
    );
    const confirmStopped = vi.fn();
    expect(
      gate.finish(paths, source, update.id, "cancel", confirmStopped)
    ).toBe(true);
    expect(confirmStopped).toHaveBeenCalledExactlyOnceWith("123:old");
    expect(gate.claim(paths, undefined, undefined, () => true)).toBe(true);
  });

  it("blocks a matching marker with a different home spelling", () => {
    const { gate, paths, source } = fixture();
    gate.reserve(paths, source, "1.8.0", "daemon", signingTeam);
    const alias = { ...paths, koedHome: `${paths.koedHome}/` };
    expect(() => gate.claim(alias, undefined, undefined, () => true)).toThrow(
      /reserving local services/
    );
    const other = { ...source, resourcesPath: "/other/Resources" };
    expect(() =>
      gate.reserve(alias, other, "1.8.0", "desktop", signingTeam)
    ).toThrow(/reserving local services/);
  });

  it("recovers a dangling home pointer without authorizing another install or home", () => {
    const { gate, paths, other, source, target } = fixture();
    const update = gate.reserve(
      paths,
      source,
      target.productVersion,
      "desktop",
      signingTeam
    );
    gate.finish(paths, source, update.id, "cancel");
    expect(gate.claim(paths, undefined, undefined, () => true)).toBe(true);
    const newer = gate.reserve(
      other,
      source,
      target.productVersion,
      "daemon",
      signingTeam
    );
    expect(() => gate.claim(paths, source, undefined, () => true)).toThrow(
      /update/i
    );
    expect(gate.claim(paths, undefined, undefined, () => true)).toBe(true);
    gate.finish(other, source, newer.id, "cancel");
  });

  it("fences the source after authorizing an unarmed manual replacement", () => {
    const { gate, paths, source, target } = fixture();
    const newer = { ...target, productVersion: "1.10.0" };
    const { id } = gate.reserve(paths, source, "1.8.0", "daemon", signingTeam);
    for (const productVersion of ["1.7.1", "1.10.0-beta.1"]) {
      expect(() =>
        gate.replacement(paths, { ...source, productVersion })
      ).toThrow();
    }
    expect(gate.replacement(paths, newer)).toMatchObject({ id });
    expect(() => gate.claim(paths, newer, id, () => true)).toThrow();
    gate.requestStop(paths, source, id, "123:old");
    expect(() =>
      gate.authorizeManualReplacement(paths, newer, id, () => {
        throw new Error("still owned");
      })
    ).toThrow("still owned");
    expect(() => gate.claim(paths, newer, id, () => true)).toThrow();
    gate.authorizeManualReplacement(paths, newer, id, (epoch) => {
      expect(epoch).toBe("123:old");
    });
    expect(gate.replacement(paths, newer)).not.toHaveProperty("handoff");
    expect(() => gate.replacement(paths, source)).toThrow();
    expect(() => gate.arm(paths, source, id)).toThrow();
    expect(() => gate.finish(paths, source, id, "cancel")).toThrow();
    expect(
      gate.acceptMaintenanceRequest(paths, source, "123:old")
    ).toBeUndefined();
    expect(gate.claim(paths, newer, id, () => true)).toBe(true);
    gate.finish(paths, newer, id, "complete");
  });

  it("recovers a newer release after reboot, even if native confirmation was lost", () => {
    const { gate, paths, other, source, target, reboot } = fixture();
    const newer = { ...target, productVersion: "1.10.0" };
    const older = { ...target, productVersion: "1.7.1" };
    const { id } = gate.reserve(
      paths,
      source,
      target.productVersion,
      "daemon",
      signingTeam
    );
    gate.arm(paths, source, id);
    expect(() =>
      gate.authorizeManualReplacement(paths, newer, id, () => {})
    ).toThrow(/update/i);
    expect(gate.replacement(paths, newer)).toMatchObject({
      id,
      handoff: "requested"
    });
    expect(() => gate.finish(paths, source, id, "cancel")).toThrow(/update/i);
    expect(() => gate.authorizeReplacement(paths, target, id, true)).toThrow(
      DesktopUpdateRecoveryError
    );
    expect(() => gate.authorizeReplacement(paths, newer, id, false)).toThrow(
      DesktopUpdateRecoveryError
    );
    reboot();
    expect(() => gate.replacement(paths, source)).toThrow(
      DesktopUpdateRecoveryError
    );
    expect(() => gate.replacement(paths, older)).toThrow(
      DesktopUpdateRecoveryError
    );
    expect(() => gate.authorizeReplacement(other, newer, id, false)).toThrow(
      /update/i
    );
    gate.authorizeReplacement(paths, newer, id, false);
    expect(() => gate.claim(paths, target, id, () => true)).toThrow(/update/i);
    expect(() => gate.finish(paths, target, id, "complete")).toThrow(/update/i);
    expect(gate.claim(paths, newer, id, () => true)).toBe(true);
    gate.finish(paths, newer, id, "complete");
  });

  it("requires a reboot if native confirmation could not identify the stage", () => {
    const { gate, paths, source, target, reboot } = fixture();
    const { id } = gate.reserve(
      paths,
      source,
      target.productVersion,
      "desktop",
      signingTeam
    );
    gate.arm(paths, source, id);
    gate.confirmHandoff(paths, source, id);
    expect(() => gate.authorizeReplacement(paths, target, id, true)).toThrow(
      DesktopUpdateRecoveryError
    );
    reboot();
    gate.authorizeReplacement(paths, target, id, false);
    expect(gate.claim(paths, target, id, () => true)).toBe(true);
  });

  it.each(["daemon", "desktop", "stopped"] as const)(
    "restores only an authorized version in the reserved home: %s",
    (mode) => {
      const { gate, paths, other, source, target } = fixture();
      const reservation = gate.reserve(
        paths,
        source,
        target.productVersion,
        mode,
        signingTeam
      );
      expect(() =>
        gate.claim(paths, target, reservation.id, () => true)
      ).toThrow(/update/i);
      gate.arm(paths, source, reservation.id);
      expect(() => gate.replacement(paths, source)).toThrow(
        DesktopUpdateRecoveryError
      );
      expect(() => gate.replacement(paths, source)).toThrow(
        /Open Koed Desktop v1\.8\.0/
      );
      expect(() => gate.replacement(other, target)).toThrow(/update/i);
      expect(gate.replacement(paths, target)).toMatchObject({
        id: reservation.id,
        signingTeam,
        resume: mode
      });
      expect(() => gate.claim(paths, target, undefined, () => true)).toThrow(
        /update/i
      );
      expect(() =>
        gate.claim(paths, source, reservation.id, () => true)
      ).toThrow(/update/i);
      expect(() =>
        gate.claim(paths, target, reservation.id, () => true)
      ).toThrow(/update/i);
      gate.confirmHandoff(paths, source, reservation.id, "update.Abc1234");
      expect(() =>
        gate.authorizeReplacement(paths, target, reservation.id, false)
      ).toThrow(DesktopUpdateRecoveryError);
      gate.authorizeReplacement(paths, target, reservation.id, true);
      if (mode === "stopped")
        expect(() =>
          gate.claim(paths, target, reservation.id, () => true)
        ).toThrow(/update/i);
      else
        expect(gate.claim(paths, target, reservation.id, () => true)).toBe(
          true
        );
      gate.finish(paths, target, reservation.id, "complete");
      expect(gate.replacement(paths, target)).toBeUndefined();
    }
  );
});
