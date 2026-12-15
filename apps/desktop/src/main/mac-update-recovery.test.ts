import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  readMacUpdateStage,
  verifyMacUpdateFinished,
  verifyShipItJobsIdle
} from "./mac-update-recovery.js";

const label = "ai.koed.desktop.ShipIt";
const contents = "/Applications/Koed.app/Contents";
const resources = `${contents}/Resources`;
const statePath = `/Users/fixture/Library/Caches/${label}/ShipItState.plist`;
const missing = (domain: string) =>
  Object.assign(new Error("launchctl failed"), {
    code: 113,
    stdout: "",
    stderr: `Bad request.\nCould not find service "${label}" in domain for ${domain}\n`
  });
const service = (state = "not running", activeCount = 0) =>
  `gui/501/${label} = {\n\tactive count = ${activeCount}\n\tstate = ${state}\n\tprogram = ${contents}/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt\n\targuments = {\n\t\t${statePath}\n\t}\n}\n`;

describe("native macOS update completion", () => {
  it("checks that the matching user job is idle and no privileged job exists", async () => {
    const inspect = vi.fn(async (domain: string) => {
      if (domain === "gui/501") return { stdout: service(), stderr: "" };
      throw missing(domain === "system" ? "system" : "uid: 501");
    });
    await expect(
      verifyShipItJobsIdle(resources, statePath, 501, inspect)
    ).resolves.toBe(true);
    expect(inspect.mock.calls).toEqual([["gui/501"], ["user/501"], ["system"]]);
  });

  it.each([
    service("running", 1),
    service("not running", 1),
    service().replace("/Applications/Koed.app", "/Applications/Other Koed.app"),
    service().replace(statePath, "/tmp/OtherShipItState.plist")
  ])("rejects a busy or unrelated job", async (stdout) => {
    const inspect = async (domain: string) => {
      if (domain === "gui/501") return { stdout, stderr: "" };
      throw missing(domain === "system" ? "system" : "uid: 501");
    };
    await expect(
      verifyShipItJobsIdle(resources, statePath, 501, inspect)
    ).resolves.toBe(false);
  });

  it("requires reboot recovery if the system job exists or is unreadable", async () => {
    for (const system of ["permission denied", "idle"]) {
      await expect(
        verifyShipItJobsIdle(resources, statePath, 501, async (domain) => {
          if (domain === "system") {
            if (system === "idle")
              return {
                stdout: service().replace("gui/501/", "system/"),
                stderr: ""
              };
            throw new Error("Permission denied");
          }
          if (domain === "user/501") throw missing("uid: 501");
          return { stdout: service(), stderr: "" };
        })
      ).resolves.toBe(false);
    }
  });

  it("requires the confirmed request to be consumed with no rollback state", async () => {
    const root = realpathSync.native(
      mkdtempSync(join(tmpdir(), "koed-shipit-"))
    );
    const paths = {
      cachePath: join(root, "Caches"),
      resourcesPath: join(root, "Koed.app", "Contents", "Resources")
    };
    const target = join(root, "Koed.app");
    const stage = "update.Abc1234";
    const cache = join(paths.cachePath, label);
    const staged = join(cache, stage, "Koed.app");
    const request = (stagedPath: string) =>
      writeFileSync(
        join(cache, "ShipItState.plist"),
        JSON.stringify({
          targetBundleURL: pathToFileURL(target).href,
          updateBundleURL: pathToFileURL(stagedPath).href,
          bundleIdentifier: "ai.koed.desktop"
        })
      );
    const noRollback = vi.fn(async () => true);
    const evidence = { jobsIdle: vi.fn(async () => true), noRollback };
    try {
      mkdirSync(paths.resourcesPath, { recursive: true });
      mkdirSync(staged, { recursive: true });
      request(staged);
      expect(readMacUpdateStage(paths)).toBe(stage);
      await expect(
        verifyMacUpdateFinished(paths, stage, evidence)
      ).resolves.toBe(false);
      rmSync(staged, { recursive: true });
      noRollback.mockResolvedValueOnce(false);
      await expect(
        verifyMacUpdateFinished(paths, stage, evidence)
      ).resolves.toBe(false);
      await expect(
        verifyMacUpdateFinished(paths, stage, evidence)
      ).resolves.toBe(true);
      request(join(cache, "update.Bcd2345", "Koed.app"));
      await expect(
        verifyMacUpdateFinished(paths, stage, evidence)
      ).resolves.toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
