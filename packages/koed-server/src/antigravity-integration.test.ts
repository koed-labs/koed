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
  checkAntigravityIntegration,
  readAntigravityCaptureRegistration,
  removeAntigravity,
  setupAntigravity
} from "./antigravity-integration.js";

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
  "Antigravity CLI integration",
  () => {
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
  }
);
