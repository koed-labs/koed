import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bundledPdsSecretProviderEnvironment,
  runApplicationSecretProvider
} from "./application-secret-provider.js";

vi.mock("./private-node-launcher.js", () => ({
  privateNodeLauncher: () => "/koed/node/bin/node"
}));

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

describe("application PDS secret provider", () => {
  it("uses one filesystem store for put, get, and delete", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pds-provider-"));
    roots.push(root);
    const environment = { KOED_HOME: root };

    await expect(
      runApplicationSecretProvider("put", "pds-runtime", "secret", environment)
    ).resolves.toEqual({ ok: true, value: null });
    await expect(
      runApplicationSecretProvider("get", "pds-runtime", undefined, environment)
    ).resolves.toEqual({ ok: true, value: "secret" });
    await expect(
      runApplicationSecretProvider(
        "delete",
        "pds-runtime",
        undefined,
        environment
      )
    ).resolves.toEqual({ ok: true, value: null });
    await expect(
      runApplicationSecretProvider("get", "pds-runtime", undefined, environment)
    ).resolves.toEqual({ ok: true, value: null });
  });

  it("configures the bundled provider without OS credential-store dependencies", () => {
    const environment = bundledPdsSecretProviderEnvironment({
      KOED_HOME: "/tmp/koed"
    });
    expect(environment.PDS_SECRET_PROVIDER).toBe("headless");
    // Providers run with a restricted environment, so the command must be the
    // private Node launcher rather than process.execPath.
    expect(environment.PDS_SECRET_PROVIDER_COMMAND).toBe("/koed/node/bin/node");
    expect(environment.PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON).toContain(
      "secret-provider"
    );
  });

  it("selects the installed profile only for the bundled Windows Desktop provider", () => {
    const platform = vi
      .spyOn(process, "platform", "get")
      .mockReturnValue("win32");
    try {
      const desktop = {
        KOED_PACKAGED_DESKTOP: "1",
        KOED_WINDOWS_DESKTOP_SLOT: "desktop"
      };
      const bundled = bundledPdsSecretProviderEnvironment(desktop);
      expect(
        JSON.parse(bundled.PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON!)
      ).toEqual([
        expect.stringMatching(/cli\.js$/),
        "--windows-desktop-profile",
        "secret-provider"
      ]);
      const custom = { ...desktop, PDS_SECRET_PROVIDER_COMMAND: "custom" };
      expect(bundledPdsSecretProviderEnvironment(custom)).toBe(custom);
    } finally {
      platform.mockRestore();
    }
  });
});
