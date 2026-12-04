import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  grantAiClientConnection,
  readAntigravityHistoricalImportConsent,
  readAntigravityLiveCaptureConsent,
  revokeAiClientConnection
} from "@koed-labs/shared/ai-client-connections";
import {
  checkAntigravityIntegration,
  discoverConnectedAntigravityInstallations,
  inspectAntigravityInstallation,
  readAntigravityCaptureRegistration,
  removeAntigravity,
  setupAntigravity,
  setupAntigravityProduct,
  removeAntigravityProduct
} from "./antigravity-integration.js";
import { changeAntigravityPreference } from "./antigravity-preferences.js";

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

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "Antigravity integration",
  () => {
    it("reads the selected CLI version before connecting", () =>
      profileFixture(async ({ env, koedHome }) => {
        expect(inspectAntigravityInstallation(env)).toEqual({
          detected: true,
          version: "1.5.21"
        });
        expect(readAntigravityCaptureRegistration(koedHome)).toBeNull();
      }));

    it("withdraws earlier App-only Historical Import without changing live Capture", () =>
      profileFixture(async ({ koedHome }) => {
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
        expect(
          readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
        ).not.toBeNull();
        expect(
          changeAntigravityPreference(koedHome, "disable-antigravity-history")
        ).toEqual({ ok: true, historyAuthorized: false });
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
        await expect(setupAntigravity(env)).rejects.toThrow(
          "entry this installation does not own"
        );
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
