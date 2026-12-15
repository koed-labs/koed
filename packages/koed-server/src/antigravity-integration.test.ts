/// <reference types="node" />
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  grantAiClientConnection,
  readAiClientConnections,
  readAntigravityHistoricalImportConsent,
  readAntigravityLiveCaptureConsent,
  revokeAiClientConnection
} from "@koed-labs/shared/ai-client-connections";
import {
  checkAntigravityIntegration,
  discoverConnectedAntigravityInstallations,
  inspectAntigravityIntegration,
  readAntigravityCaptureRegistration,
  readAntigravityMemoryProfileHome,
  removeAntigravity,
  setupAntigravity,
  setupAntigravityProduct,
  windowsAntigravityProfileEnvironment,
  removeAntigravityProduct
} from "./antigravity-integration.js";
import { changeAntigravityPreference } from "./antigravity-preferences.js";
import { collectKoedServerStatus } from "./status.js";
import { runIntegrationCommand } from "./cli-integration-operations.js";
import type {
  IntegrationOperation,
  IntegrationOptions
} from "./cli-integrations.js";

const cli = async (
  env: NodeJS.ProcessEnv,
  command: IntegrationOperation,
  options: Omit<IntegrationOptions, "client"> = {}
) => {
  let output = "";
  const stream = {
    write: (chunk: string | Uint8Array) => {
      output += chunk;
      return true;
    }
  };
  try {
    for (const key of [
      "HOME",
      "KOED_HOME",
      "KOED_REPO_ROOT",
      "KOED_ANTIGRAVITY_EXECUTABLE",
      "KOED_ANTIGRAVITY_APP_EXECUTABLE",
      "MEMORY_NODE_COMMAND"
    ])
      vi.stubEnv(key, env[key]);
    const code = await runIntegrationCommand(
      command,
      { client: "antigravity", json: true, ...options },
      { stdout: stream, stderr: stream }
    );
    return {
      code,
      output: options.json === false ? output : (JSON.parse(output) as unknown)
    };
  } finally {
    vi.unstubAllEnvs();
  }
};

const profileFixture = async (
  run: (fixture: {
    env: NodeJS.ProcessEnv;
    home: string;
    koedHome: string;
    hooksPath: string;
    mcpPath: string;
  }) => Promise<void>
) => {
  const sandbox = await mkdtemp(
    path.join(os.tmpdir(), "antigravity-integration-")
  );
  try {
    const home = path.join(sandbox, "home");
    const configDir = path.join(home, ".gemini", "config");
    const koedHome = path.join(sandbox, "Koed's home");
    const repoRoot = path.join(sandbox, "Koed source");
    const dist = path.join(repoRoot, "packages", "mcp-server", "dist");
    const executable = path.join(home, "agy");
    await mkdir(configDir, { recursive: true });
    await mkdir(dist, { recursive: true });
    await writeFile(executable, "#!/bin/sh\nprintf '%s\\n' 1.5.21\n", {
      mode: 0o700
    });
    await writeFile(path.join(dist, "cli.js"), "");
    await writeFile(path.join(dist, "capture-hook.js"), "");
    const hooksPath = path.join(configDir, "hooks.json");
    const mcpPath = path.join(configDir, "mcp_config.json");
    await run({
      env: {
        ...process.env,
        HOME: home,
        KOED_HOME: koedHome,
        KOED_REPO_ROOT: repoRoot,
        KOED_ANTIGRAVITY_EXECUTABLE: executable,
        KOED_ANTIGRAVITY_APP_EXECUTABLE: path.join(home, "missing-app"),
        MEMORY_NODE_COMMAND: process.execPath
      },
      home,
      koedHome,
      hooksPath,
      mcpPath
    });
  } finally {
    await rm(sandbox, { recursive: true });
  }
};

it("keeps Antigravity sign-in and Memory Model data in the same Windows profile", () => {
  const home = "C:\\Koed Profile\\integrations\\antigravity-memory";
  expect(windowsAntigravityProfileEnvironment(home)).toEqual({
    HOME: home,
    USERPROFILE: home,
    APPDATA: home + "\\AppData\\Roaming",
    LOCALAPPDATA: home + "\\AppData\\Local",
    TEMP: home,
    TMP: home,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1"
  });
});

it.runIf(process.platform === "win32")(
  "discovers agy.exe under LocalAppData using the Windows profile",
  async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "koed agy "));
    try {
      const bin = path.join(home, "Local", "agy", "bin");
      await mkdir(bin, { recursive: true });
      // Node supplies a deterministic --version executable without requiring a client login.
      await copyFile(process.execPath, path.join(bin, "agy.exe"));
      const result = inspectAntigravityIntegration(
        path.join(home, "koed"),
        "cli",
        {
          HOME: path.join(home, "unused"),
          USERPROFILE: home,
          LOCALAPPDATA: path.join(home, "Local"),
          PATH: ""
        }
      );
      expect(result).toMatchObject({
        detected: true,
        registered: false,
        version: process.versions.node
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
);

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "Antigravity integration",
  () => {
    it("deselects a private profile without reconnecting or reinstalling hooks", () =>
      profileFixture(async ({ env, koedHome, hooksPath }) => {
        expect(
          await cli(env, "setup", { memoryModelProfile: true })
        ).toMatchObject({
          code: 0,
          output: {
            memoryModelProfile: { loginCommand: expect.any(String) as unknown }
          }
        });
        const file = path.join(
          readAntigravityMemoryProfileHome(koedHome)!,
          "retained"
        );
        await writeFile(file, "keep");
        expect((await cli(env, "remove")).code).toBe(0);
        const before = readAiClientConnections(koedHome);
        expect(
          await cli(env, "setup", { withoutMemoryModelProfile: true })
        ).toMatchObject({
          code: 0,
          output: {
            captureConnected: false,
            historyAuthorized: false,
            memoryModelProfile: null
          }
        });
        expect(readAiClientConnections(koedHome)).toEqual(before);
        expect(readAntigravityMemoryProfileHome(koedHome)).toBeNull();
        expect(await readFile(file, "utf8")).toBe("keep");
        expect(readAntigravityCaptureRegistration(koedHome)).toBeNull();
        expect(
          JSON.parse(await readFile(hooksPath, "utf8"))
        ).not.toHaveProperty("koed");
        expect(
          (
            await cli(env, "setup", {
              withoutMemoryModelProfile: true,
              importHistory: true
            })
          ).code
        ).toBe(1);
        expect(readAiClientConnections(koedHome)).toEqual(before);
      }));

    it("cannot authorize another profile through an earlier registration", () =>
      profileFixture(async ({ env, home, koedHome }) => {
        await cli(env, "setup", { withoutHistory: true });
        expect((await cli(env, "setup")).code).toBe(0);
        const before = readAiClientConnections(koedHome);
        const other = path.join(home, "other");
        await mkdir(other);
        expect(
          await cli({ ...env, HOME: other }, "setup", { importHistory: true })
        ).toMatchObject({
          code: 1,
          output: {
            ok: false,
            error: expect.stringContaining("changing profiles") as unknown,
            historyAuthorized: false
          }
        });
        expect(readAiClientConnections(koedHome)).toEqual(before);
        expect(readAntigravityCaptureRegistration(koedHome)?.home).toBe(
          await realpath(home)
        );
      }));

    it.each(["cli", "app"] as const)(
      "can manage the remaining installation after removing the %s",
      (removed) =>
        profileFixture(async ({ env, home, koedHome }) => {
          const app = path.join(home, "app");
          await writeFile(app, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
          env.KOED_ANTIGRAVITY_APP_EXECUTABLE = app;
          expect((await cli(env, "setup")).code).toBe(0);
          expect((await cli(env, "setup", { withoutHistory: true })).code).toBe(
            0
          );
          const live = readAntigravityLiveCaptureConsent(
            koedHome,
            "antigravity"
          );
          const file =
            removed === "app" ? app : env.KOED_ANTIGRAVITY_EXECUTABLE!;
          await chmod(file, 0o600);
          expect((await cli(env, "check")).code).toBe(1);
          expect(() =>
            changeAntigravityPreference(
              koedHome,
              "enable-antigravity-history",
              env
            )
          ).toThrow(/not executable/);
          await rm(file);
          for (const command of ["check", "repair"] as const)
            expect(await cli(env, command)).toMatchObject({
              code: 0,
              output: { captureConnected: true, historyAuthorized: false }
            });
          expect(
            await cli(env, "setup", { importHistory: true })
          ).toMatchObject({
            code: 0,
            output: { captureConnected: true, historyAuthorized: true }
          });
          expect(
            readAntigravityLiveCaptureConsent(koedHome, "antigravity")
          ).toEqual(live);
        })
    );

    it("checks the active native profile for both Desktop installations", () =>
      profileFixture(async ({ env, home, koedHome }) => {
        env.KOED_ANTIGRAVITY_APP_EXECUTABLE = env.KOED_ANTIGRAVITY_EXECUTABLE;
        expect((await cli(env, "setup")).code).toBe(0);
        const before = readAiClientConnections(koedHome);
        const other = path.join(home, "other");
        await mkdir(other);
        const status = await collectKoedServerStatus(
          { ...env, HOME: other },
          {
            appRuntime: null,
            desktopRuntimeCapability: null,
            fetch: async () => new Response(null, { status: 503 }),
            spawnSync: () => ({
              status: 1,
              stdout: "",
              stderr: "",
              pid: 0,
              output: [],
              signal: null
            })
          }
        );
        for (const component of [status.antigravity, status.antigravityApp])
          expect(component).toMatchObject({
            configured: false,
            state: "needs_attention",
            message: expect.stringContaining("changing profiles") as unknown
          });
        expect(readAiClientConnections(koedHome)).toEqual(before);
      }));

    it("rejects a downgraded CLI before granting history from Desktop or the CLI", () =>
      profileFixture(async ({ env, koedHome }) => {
        expect((await cli(env, "setup")).code).toBe(0);
        expect((await cli(env, "setup", { withoutHistory: true })).code).toBe(
          0
        );
        const before = readAiClientConnections(koedHome);
        await writeFile(
          env.KOED_ANTIGRAVITY_EXECUTABLE!,
          "#!/bin/sh\necho 1.5.20\n"
        );
        expect(await cli(env, "check")).toMatchObject({
          code: 1,
          output: { clientVersion: "1.5.20", historyAuthorized: false }
        });
        expect(() =>
          changeAntigravityPreference(
            koedHome,
            "enable-antigravity-history",
            env
          )
        ).toThrow(/1\.5\.21/);
        expect((await cli(env, "setup", { importHistory: true })).code).toBe(1);
        expect(readAiClientConnections(koedHome)).toEqual(before);
        await writeFile(
          env.KOED_ANTIGRAVITY_EXECUTABLE!,
          "#!/bin/sh\necho 1.5.24\n"
        );
        expect(await cli(env, "check")).toMatchObject({
          code: 0,
          output: { clientVersion: "1.5.24" }
        });
        expect(
          changeAntigravityPreference(
            koedHome,
            "enable-antigravity-history",
            env
          )
        ).toEqual({ ok: true, historyAuthorized: true });
      }));

    it("reports a failed App installation even with a working CLI", () =>
      profileFixture(async ({ env, koedHome, hooksPath }) => {
        expect((await cli(env, "setup")).code).toBe(0);
        const before = readAiClientConnections(koedHome);
        const hooks = JSON.parse(await readFile(hooksPath, "utf8")) as Record<
          string,
          unknown
        >;
        await writeFile(
          hooksPath,
          JSON.stringify({ ...hooks, "koed-app": { custom: true } })
        );
        env.KOED_ANTIGRAVITY_APP_EXECUTABLE = env.KOED_ANTIGRAVITY_EXECUTABLE;
        for (const command of ["setup", "check", "repair"] as const) {
          expect(await cli(env, command)).toMatchObject({
            code: 1,
            output: {
              ok: false,
              error: expect.stringMatching(
                /Antigravity App.*hooks\.json/
              ) as unknown,
              captureConnected: true
            }
          });
          expect(readAiClientConnections(koedHome)).toEqual(before);
          expect(checkAntigravityIntegration(koedHome).ok).toBe(true);
        }
        expect(
          changeAntigravityPreference(
            koedHome,
            "enable-antigravity-memory-profile",
            env
          )
        ).toMatchObject({ privateMemoryProfileSelected: true });
      }));

    it("reports retained Capture and history when App-only profile setup fails", () =>
      profileFixture(async ({ env, koedHome, home }) => {
        env.KOED_ANTIGRAVITY_APP_EXECUTABLE = env.KOED_ANTIGRAVITY_EXECUTABLE;
        env.KOED_ANTIGRAVITY_EXECUTABLE = path.join(home, "missing-cli");
        expect(
          await cli(env, "setup", { memoryModelProfile: true })
        ).toMatchObject({
          code: 1,
          output: {
            ok: false,
            captureConnected: true,
            historyAuthorized: true,
            memoryModelProfile: {
              ok: false,
              error: expect.stringContaining("command-line") as unknown
            }
          }
        });
        expect(
          readAntigravityLiveCaptureConsent(koedHome, "antigravity-app")
        ).not.toBeNull();
        expect(
          readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
        ).not.toBeNull();
        expect(readAntigravityMemoryProfileHome(koedHome)).toBeNull();
        await cli(env, "setup", { withoutHistory: true });
        const result = await cli(env, "setup", {
          memoryModelProfile: true,
          json: false
        });
        expect(result.code).toBe(1);
        expect(result.output).toContain(
          "Capture is connected. Historical Import is off."
        );
      }));

    it("reads the selected CLI version before connecting", () =>
      profileFixture(async ({ env, koedHome }) => {
        expect(
          inspectAntigravityIntegration(koedHome, "cli", env)
        ).toMatchObject({
          detected: true,
          version: "1.5.21"
        });
        expect(readAntigravityCaptureRegistration(koedHome)).toBeNull();
      }));

    it("withdraws earlier App-only Historical Import without changing live Capture", () =>
      profileFixture(async ({ env, home, koedHome }) => {
        env.KOED_ANTIGRAVITY_APP_EXECUTABLE = env.KOED_ANTIGRAVITY_EXECUTABLE;
        env.KOED_ANTIGRAVITY_EXECUTABLE = path.join(home, "missing-cli");
        expect((await setupAntigravity(env, undefined, "app")).ok).toBe(true);
        expect(
          grantAiClientConnection(koedHome, "antigravity-app", 0, undefined, {
            historicalImport: true
          })
        ).toBe(true);
        const live = readAntigravityLiveCaptureConsent(
          koedHome,
          "antigravity-app"
        );
        expect(live).not.toBeNull();
        const permissions = { captureConnected: true, historyAuthorized: true };
        expect(await cli(env, "check")).toMatchObject({
          code: 0,
          output: permissions
        });
        expect(
          await cli(env, "setup", { withoutMemoryModelProfile: true })
        ).toMatchObject({ code: 0, output: permissions });
        expect(
          readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
        ).not.toBeNull();
        expect(
          changeAntigravityPreference(koedHome, "disable-antigravity-history")
        ).toEqual({ ok: true, historyAuthorized: false });
        expect(await cli(env, "check")).toMatchObject({
          code: 0,
          output: { captureConnected: true, historyAuthorized: false }
        });
        expect(
          readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
        ).toBeNull();
        expect(
          readAntigravityLiveCaptureConsent(koedHome, "antigravity-app")
        ).toEqual(live);
        expect(
          readAntigravityLiveCaptureConsent(koedHome, "antigravity")
        ).toBeNull();
      }));

    it.each(["cli", "app"] as const)(
      "connects the %s first and discovers the other installation without new consent",
      (first) =>
        profileFixture(async ({ env, home, koedHome, hooksPath }) => {
          const cli = path.join(home, "agy");
          const app = path.join(home, "antigravity-app");
          const native = "#!/bin/sh\nprintf '%s\\n' 1.5.21\n";
          if (first === "app") {
            await rm(cli);
            await writeFile(app, native, { mode: 0o700 });
          }
          const environment = { ...env, KOED_ANTIGRAVITY_APP_EXECUTABLE: app };
          const fail = () => {
            throw new Error("Unexpected discovery error");
          };
          expect(await setupAntigravityProduct(environment)).toMatchObject({
            ok: true
          });
          expect(
            readAntigravityCaptureRegistration(koedHome, first)
          ).not.toBeNull();
          const second = first === "app" ? "cli" : "app";
          const newPath = second === "app" ? app : cli;
          expect(
            readAntigravityCaptureRegistration(koedHome, second)
          ).toBeNull();
          await writeFile(newPath, native, { mode: 0o700 });
          expect(
            await discoverConnectedAntigravityInstallations(environment, fail)
          ).toBe(false);
          expect(
            grantAiClientConnection(koedHome, "antigravity", 0, undefined, {
              antigravityUnified: true
            })
          ).toBe(true);
          expect(
            await discoverConnectedAntigravityInstallations(environment, fail)
          ).toBe(true);
          expect(checkAntigravityIntegration(koedHome, second).ok).toBe(true);
          expect(
            readAntigravityLiveCaptureConsent(koedHome, "antigravity-app")
          ).toEqual(readAntigravityLiveCaptureConsent(koedHome, "antigravity"));
          expect(
            readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
          ).toBeNull();
          expect(
            grantAiClientConnection(koedHome, "antigravity", 1, undefined, {
              historicalImport: true
            })
          ).toBe(true);
          expect(
            readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
          ).toEqual(
            readAntigravityHistoricalImportConsent(koedHome, "antigravity")
          );
          expect(
            revokeAiClientConnection(koedHome, "antigravity", {
              antigravityUnified: true
            })
          ).toBe(true);
          expect(removeAntigravityProduct(koedHome)).toMatchObject({
            ok: true
          });
          expect(
            readAntigravityLiveCaptureConsent(koedHome, "antigravity-app")
          ).toBeNull();
          expect(
            await discoverConnectedAntigravityInstallations(environment, fail)
          ).toBe(false);
          expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual({});
        })
    );

    it("sets up, checks, repairs, and removes only its own entries", () =>
      profileFixture(async ({ env, home, koedHome, hooksPath, mcpPath }) => {
        const otherHook = {
          user: { SessionStart: [{ command: "user-helper" }] }
        };
        const otherMcp = { mcpServers: { user: { command: "/usr/bin/true" } } };
        await writeFile(hooksPath, JSON.stringify(otherHook));
        await writeFile(mcpPath, JSON.stringify(otherMcp));
        expect(checkAntigravityIntegration(koedHome).ok).toBe(false);
        expect(await setupAntigravity(env)).toMatchObject({
          ok: true,
          clientVersion: "1.5.21"
        });
        expect(readAntigravityCaptureRegistration(koedHome)).toMatchObject({
          koedHome,
          home: await realpath(home)
        });
        const hooks = await readFile(hooksPath, "utf8");
        const mcp = await readFile(mcpPath, "utf8");
        expect(JSON.parse(hooks)).toMatchObject(otherHook);
        expect(JSON.parse(mcp)).toMatchObject(otherMcp);
        const parsedHooks = JSON.parse(hooks) as {
          koed?: { SessionStart?: Array<{ command?: string }> };
        };
        expect(parsedHooks.koed?.SessionStart?.[0]?.command).toContain(
          "Koed'\\''s home"
        );
        expect(checkAntigravityIntegration(koedHome).ok).toBe(true);
        expect(await setupAntigravity(env)).toMatchObject({ ok: true });
        expect(await readFile(hooksPath, "utf8")).toBe(hooks);
        await writeFile(hooksPath, JSON.stringify(otherHook));
        expect(checkAntigravityIntegration(koedHome).ok).toBe(false);
        expect(await setupAntigravity(env)).toMatchObject({ ok: true });
        expect(await readFile(hooksPath, "utf8")).toBe(hooks);
        expect(removeAntigravity(koedHome)).toEqual({ ok: true, koedHome });
        expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual(
          otherHook
        );
        expect(JSON.parse(await readFile(mcpPath, "utf8"))).toEqual(otherMcp);
        expect(readAntigravityCaptureRegistration(koedHome)).toBeNull();
      }));

    it("refuses a reserved MCP entry that Koed did not install", () =>
      profileFixture(async ({ env, koedHome, mcpPath }) => {
        const existing = JSON.stringify({
          mcpServers: { koed: { command: "independently-configured" } }
        });
        await writeFile(mcpPath, existing);
        await expect(setupAntigravity(env)).rejects.toThrow(
          "entry this installation does not own"
        );
        const result = await setupAntigravityProduct(env, undefined, {
          replaceKoedIntegration: true
        });
        expect(result.ok).toBe(false);
        expect(result.error).toContain("mcp_config.json");
        expect(await readFile(mcpPath, "utf8")).toBe(existing);
        expect(readAntigravityCaptureRegistration(koedHome)).toBeNull();
      }));

    it.each(["cli", "app"] as const)(
      "reinstalls the %s after losing its receipt and moving the runtime",
      (surface) =>
        profileFixture(async ({ env, koedHome, hooksPath, mcpPath }) => {
          const config = {
            ...env,
            KOED_ANTIGRAVITY_APP_EXECUTABLE: env.KOED_ANTIGRAVITY_EXECUTABLE
          };
          const oldRoot = env.KOED_REPO_ROOT!;
          const newRoot = path.join(path.dirname(oldRoot), "New Koed source");
          const oldDist = path.join(oldRoot, "packages", "mcp-server", "dist");
          const newDist = path.join(newRoot, "packages", "mcp-server", "dist");
          await mkdir(newDist, { recursive: true });
          await writeFile(path.join(newDist, "cli.js"), "");
          await writeFile(path.join(newDist, "capture-hook.js"), "");
          const userHooks = { Stop: [{ command: "user-hook", timeout: 4 }] };
          const userServer = { command: "user-server" };
          await writeFile(hooksPath, JSON.stringify({ user: userHooks }));
          await writeFile(
            mcpPath,
            JSON.stringify({ mcpServers: { user: userServer } })
          );
          expect(
            await setupAntigravity(config, undefined, surface)
          ).toMatchObject({ ok: true });
          await rm(
            path.join(koedHome, "config", "antigravity-" + surface + ".json")
          );
          await rm(oldDist, { recursive: true });

          const reinstalled = { ...config, KOED_REPO_ROOT: newRoot };
          expect(
            await setupAntigravity(reinstalled, undefined, surface)
          ).toMatchObject({ ok: true });
          expect(
            readAntigravityCaptureRegistration(koedHome, surface)
          ).toMatchObject({
            hook: path.join(newDist, "capture-hook.js"),
            mcp: path.join(newDist, "cli.js")
          });
          expect(
            await setupAntigravity(reinstalled, undefined, surface)
          ).toMatchObject({ ok: true });
          expect(removeAntigravity(koedHome, surface).ok).toBe(true);
          expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual({
            user: userHooks
          });
          expect(JSON.parse(await readFile(mcpPath, "utf8"))).toEqual({
            mcpServers: { user: userServer }
          });
        })
    );

    it("preserves generated entries for another Koed home", () =>
      profileFixture(async ({ env, koedHome, hooksPath, mcpPath }) => {
        expect(await setupAntigravity(env)).toMatchObject({ ok: true });
        const hooks = await readFile(hooksPath, "utf8");
        const mcp = await readFile(mcpPath, "utf8");
        await expect(
          setupAntigravity({ ...env, KOED_HOME: koedHome + "-other" })
        ).rejects.toThrow("entry this installation does not own");
        expect(await readFile(hooksPath, "utf8")).toBe(hooks);
        expect(await readFile(mcpPath, "utf8")).toBe(mcp);
      }));

    it("repairs an Antigravity integration from another Koed home", () =>
      profileFixture(async ({ env, koedHome, hooksPath, mcpPath }) => {
        const userHooks = { Stop: [{ command: "user-hook", timeout: 4 }] };
        const userServer = { command: "user-server" };
        await writeFile(hooksPath, JSON.stringify({ user: userHooks }));
        await writeFile(
          mcpPath,
          JSON.stringify({ mcpServers: { user: userServer } })
        );
        const previousHome = koedHome + "-dev";
        const previous = { ...env, KOED_HOME: previousHome };
        expect(await setupAntigravityProduct(previous)).toMatchObject({
          ok: true
        });
        const previousHooks = await readFile(hooksPath, "utf8");
        const previousMcp = await readFile(mcpPath, "utf8");
        expect(
          inspectAntigravityIntegration(koedHome, "cli", env)
        ).toMatchObject({
          registered: false,
          repairable: true,
          result: { ok: false }
        });
        const status = await collectKoedServerStatus(env, {
          appRuntime: null,
          desktopRuntimeCapability: null,
          fetch: async () => new Response(null, { status: 503 }),
          spawnSync: () => ({
            status: 1,
            stdout: "",
            stderr: "",
            pid: 0,
            output: [],
            signal: null
          })
        });
        expect(status.antigravity).toMatchObject({
          configured: false,
          detected: true,
          state: "needs_attention"
        });
        expect(await cli(env, "setup")).toMatchObject({
          code: 1,
          output: { ok: false }
        });
        expect(await readFile(hooksPath, "utf8")).toBe(previousHooks);
        expect(await readFile(mcpPath, "utf8")).toBe(previousMcp);

        expect(await cli(env, "repair")).toMatchObject({
          code: 0,
          output: { ok: true, captureConnected: true }
        });
        expect(checkAntigravityIntegration(koedHome).ok).toBe(true);
        expect(checkAntigravityIntegration(previousHome).ok).toBe(false);
        expect(JSON.parse(await readFile(hooksPath, "utf8"))).toMatchObject({
          user: userHooks
        });
        expect(JSON.parse(await readFile(mcpPath, "utf8"))).toMatchObject({
          mcpServers: {
            user: userServer,
            koed: { env: { KOED_HOME: koedHome } }
          }
        });
      }));

    it.each(["custom App hook", "failed final verification"])(
      "keeps the previous CLI connection when Repair encounters a %s",
      (failure) =>
        profileFixture(async ({ env, home, koedHome, hooksPath, mcpPath }) => {
          expect((await cli(env, "setup")).code).toBe(0);
          const newHome = path.join(home, "new");
          const repair = {
            ...env,
            KOED_HOME: newHome,
            KOED_ANTIGRAVITY_APP_EXECUTABLE: env.KOED_ANTIGRAVITY_EXECUTABLE
          };
          if (failure === "custom App hook") {
            const hooks = JSON.parse(
              await readFile(hooksPath, "utf8")
            ) as Record<string, unknown>;
            hooks["koed-app"] = { Stop: [{ command: "custom", timeout: 4 }] };
            await writeFile(hooksPath, JSON.stringify(hooks));
          } else {
            // Fail the second version probe, after Koed writes the new receipt.
            await writeFile(
              env.KOED_ANTIGRAVITY_EXECUTABLE!,
              '#!/bin/sh\n[ -f "$HOME/new/config/antigravity-cli.json" ] && exit 1\necho 1.5.21\n'
            );
          }
          const hooks = await readFile(hooksPath, "utf8");
          const mcp = await readFile(mcpPath, "utf8");
          const grants = readAiClientConnections(koedHome);
          expect(await cli(repair, "repair")).toMatchObject({
            code: 1,
            output: {
              ok: false,
              captureConnected: false,
              error: expect.stringMatching(
                failure === "custom App hook"
                  ? /Antigravity App.*hooks\.json/
                  : /CLI version/
              ) as unknown
            }
          });
          expect(await readFile(hooksPath, "utf8")).toBe(hooks);
          expect(await readFile(mcpPath, "utf8")).toBe(mcp);
          expect(readAntigravityCaptureRegistration(newHome, "cli")).toBeNull();
          expect(readAntigravityCaptureRegistration(newHome, "app")).toBeNull();
          expect(
            readAiClientConnections(newHome)?.clients.antigravity?.connected
          ).not.toBe(true);
          expect(readAiClientConnections(koedHome)).toEqual(grants);
          expect(checkAntigravityIntegration(koedHome, "cli").ok).toBe(true);
        })
    );

    it("repairs the CLI and App together when both belong to an older installation", () =>
      profileFixture(async ({ env, koedHome }) => {
        env.KOED_ANTIGRAVITY_APP_EXECUTABLE = env.KOED_ANTIGRAVITY_EXECUTABLE;
        expect(
          (await cli({ ...env, KOED_HOME: koedHome + "-old" }, "setup")).code
        ).toBe(0);
        expect(await cli(env, "repair")).toMatchObject({
          code: 0,
          output: { captureConnected: true }
        });
        expect(checkAntigravityIntegration(koedHome, "cli").ok).toBe(true);
        expect(checkAntigravityIntegration(koedHome, "app").ok).toBe(true);
      }));

    it("preserves a custom command added to the Koed hook entry", () =>
      profileFixture(async ({ env, hooksPath, mcpPath }) => {
        expect(await setupAntigravity(env)).toMatchObject({ ok: true });
        const hooks = JSON.parse(await readFile(hooksPath, "utf8")) as {
          koed: { Stop: Array<{ command: string; timeout: number }> };
        };
        hooks.koed.Stop.push({ command: "user-hook", timeout: 2 });
        const customized = JSON.stringify(hooks);
        const mcp = await readFile(mcpPath, "utf8");
        await writeFile(hooksPath, customized);
        const result = await setupAntigravityProduct(env, undefined, {
          replaceKoedIntegration: true
        });
        expect(result.ok).toBe(false);
        expect(result.error).toContain("hooks.json");
        expect(await readFile(hooksPath, "utf8")).toBe(customized);
        expect(await readFile(mcpPath, "utf8")).toBe(mcp);
      }));

    it("configures the App independently and preserves the other connected surface", () =>
      profileFixture(async ({ env, koedHome, hooksPath, mcpPath }) => {
        await writeFile(mcpPath, "");
        const appEnv = {
          ...env,
          KOED_ANTIGRAVITY_EXECUTABLE: "/not-installed/agy",
          KOED_ANTIGRAVITY_APP_EXECUTABLE: env.KOED_ANTIGRAVITY_EXECUTABLE
        };
        expect(await setupAntigravity(appEnv, undefined, "app")).toMatchObject({
          ok: true
        });
        expect(checkAntigravityIntegration(koedHome).ok).toBe(false);
        expect(checkAntigravityIntegration(koedHome, "app").ok).toBe(true);
        expect(await setupAntigravity(env)).toMatchObject({ ok: true });
        expect(JSON.parse(await readFile(hooksPath, "utf8"))).toMatchObject({
          koed: {},
          "koed-app": {
            SessionStart: [expect.any(Object)],
            PreInvocation: [expect.any(Object)],
            PreToolUse: [expect.any(Object)],
            Stop: [expect.any(Object)]
          }
        });
        expect(removeAntigravity(koedHome, "app").ok).toBe(true);
        expect(checkAntigravityIntegration(koedHome).ok).toBe(true);
        expect(JSON.parse(await readFile(mcpPath, "utf8"))).toMatchObject({
          mcpServers: { koed: {} }
        });
        expect(removeAntigravity(koedHome).ok).toBe(true);
        expect(JSON.parse(await readFile(mcpPath, "utf8"))).toEqual({
          mcpServers: {}
        });
      }));

    it("repairs App scope hooks without replacing Stop or user settings", () =>
      profileFixture(async ({ env, koedHome, hooksPath }) => {
        const appEnv = {
          ...env,
          KOED_ANTIGRAVITY_APP_EXECUTABLE: env.KOED_ANTIGRAVITY_EXECUTABLE
        };
        await setupAntigravity(appEnv, undefined, "app");
        const file = path.join(koedHome, "config", "antigravity-app.json");
        const registration = readAntigravityCaptureRegistration(
          koedHome,
          "app"
        )!;
        delete registration.startupFolderHook;
        delete registration.invocationScopeHook;
        await writeFile(file, JSON.stringify(registration));
        const hooks = JSON.parse(await readFile(hooksPath, "utf8")) as Record<
          string,
          Record<string, unknown>
        >;
        const old = hooks["koed-app"]!;
        delete old.SessionStart;
        delete old.PreInvocation;
        delete old.PreToolUse;
        const user = { Stop: [{ command: "user-local-capture" }] };
        hooks.user = user;
        await writeFile(hooksPath, JSON.stringify(hooks));
        expect(checkAntigravityIntegration(koedHome, "app").ok).toBe(false);
        await expect(
          setupAntigravity(appEnv, undefined, "app")
        ).resolves.toMatchObject({ ok: true });
        const repaired = JSON.parse(
          await readFile(hooksPath, "utf8")
        ) as Record<string, Record<string, unknown>>;
        expect(repaired["koed-app"]?.SessionStart).toHaveLength(1);
        expect(repaired["koed-app"]?.PreInvocation).toHaveLength(1);
        expect(repaired["koed-app"]?.PreToolUse).toHaveLength(1);
        expect(repaired["koed-app"]?.Stop).toEqual(old.Stop);
        expect(repaired.user).toEqual(user);
      }));

    it("keeps MCP configuration independent when the clients have separate profiles", () =>
      profileFixture(async ({ env, home, koedHome, mcpPath }) => {
        const otherHome = path.join(home, "app-profile");
        await mkdir(otherHome);
        expect(await setupAntigravity(env)).toMatchObject({ ok: true });
        expect(
          await setupAntigravity(
            {
              ...env,
              HOME: otherHome,
              KOED_ANTIGRAVITY_APP_EXECUTABLE: env.KOED_ANTIGRAVITY_EXECUTABLE
            },
            undefined,
            "app"
          )
        ).toMatchObject({ ok: true });
        const appMcp = path.join(
          otherHome,
          ".gemini",
          "config",
          "mcp_config.json"
        );
        // Even when the App is absent from discovery, a new product grant
        // would cover the registration in the other native profile.
        expect(
          grantAiClientConnection(koedHome, "antigravity", 0, undefined, {
            antigravityUnified: true
          })
        ).toBe(true);
        expect(() =>
          changeAntigravityPreference(
            koedHome,
            "enable-antigravity-history",
            env
          )
        ).toThrow(/changing profiles/);
        expect(
          readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
        ).toBeNull();
        expect(removeAntigravity(koedHome).ok).toBe(true);
        expect(JSON.parse(await readFile(mcpPath, "utf8"))).toEqual({
          mcpServers: {}
        });
        expect(JSON.parse(await readFile(appMcp, "utf8"))).toMatchObject({
          mcpServers: { koed: {} }
        });
        expect(checkAntigravityIntegration(koedHome, "app").ok).toBe(true);
      }));

    it("restores the sibling MCP registration when removing a newer runtime registration", () =>
      profileFixture(async ({ env, koedHome, mcpPath }) => {
        expect(await setupAntigravity(env)).toMatchObject({ ok: true });
        const cliEntry = await readFile(mcpPath, "utf8");
        expect(
          await setupAntigravity(
            {
              ...env,
              KOED_ANTIGRAVITY_APP_EXECUTABLE: env.KOED_ANTIGRAVITY_EXECUTABLE,
              MEMORY_NODE_COMMAND: env.KOED_ANTIGRAVITY_EXECUTABLE
            },
            undefined,
            "app"
          )
        ).toMatchObject({ ok: true });
        expect(await readFile(mcpPath, "utf8")).not.toBe(cliEntry);
        expect(checkAntigravityIntegration(koedHome).ok).toBe(true);
        expect(removeAntigravity(koedHome, "app").ok).toBe(true);
        expect(await readFile(mcpPath, "utf8")).toBe(cliEntry);
      }));
  }
);
