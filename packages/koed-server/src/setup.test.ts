import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as appRuntime from "./app-runtime.js";
import { renderCodexBlock } from "./codex-config-block.mjs";
import {
  configureCodexIntegrationForRemoteBackend,
  removeCodexIntegration,
  repairCodexIntegration,
  setupCodex,
  setupCore
} from "./setup.js";

const temps: string[] = [];
const tempDir = () => {
  const path = mkdtempSync(resolve(tmpdir(), "koed-server-setup-"));
  temps.push(path);
  return path;
};

const spawnResult = (status = 0, stdout = "ok", stderr = "") =>
  ({ stdout, stderr, status, signal: null, pid: 1, output: [] }) as never;

const writeRuntimeState = (
  root: string,
  dependencyMode: "bundled-local" | "external" = "bundled-local",
  pid = process.pid,
  automaticPorts = false
): void => {
  mkdirSync(resolve(root, "run"), { recursive: true });
  writeFileSync(
    resolve(root, "run/koed-server.json"),
    JSON.stringify({
      pid,
      startedAt: "2026-01-01T00:00:00.000Z",
      repoRoot: root,
      apiUrl: "http://localhost:43300",
      dependencyMode,
      automaticPorts,
      services: []
    })
  );
};

const writeLocalPorts = (root: string, postgres = "45432"): void => {
  mkdirSync(resolve(root, "config"), { recursive: true });
  writeFileSync(
    resolve(root, "config/local-ports.json"),
    JSON.stringify({ postgres })
  );
};

const writeLocalSecrets = (
  root: string,
  secrets: Record<string, unknown>
): void => {
  mkdirSync(resolve(root, "config"), { recursive: true });
  writeFileSync(
    resolve(root, "config/local-service-secrets.json"),
    JSON.stringify(secrets)
  );
};

const runSetupCodex = (
  options: Parameters<typeof setupCodex>[0]
): ReturnType<typeof setupCodex> =>
  setupCodex({
    resolveRuntime: (paths) =>
      ({
        kind: "source",
        artifactSource: "source-checkout",
        root: paths.repoRoot,
        apiEntry: resolve(paths.repoRoot, "api.js"),
        workerEntry: resolve(paths.repoRoot, "worker.js"),
        embeddingServiceEntry: resolve(paths.repoRoot, "embedding.js"),
        privacyServiceEntry: resolve(paths.repoRoot, "privacy.js"),
        mcpCli: resolve(paths.repoRoot, "mcp.js"),
        localAiRuntime: resolve(paths.repoRoot, "local-ai.js"),
        captureHook: resolve(paths.repoRoot, "capture.js"),
        dbPackageRoot: resolve(paths.repoRoot, "db"),
        missing: []
      }) as never,
    provisionLocalApiToken: async () => ({
      token: "core-token",
      reused: true,
      ownerUserId: "personal-owner"
    }),
    resolveCodexExecutable: () => "/bin/sh",
    registerAiClient: () => true,
    ...options
  });

const writeMcpRuntimeArtifacts = (
  root: string,
  includeGuidance = true
): void => {
  const dist = resolve(root, "packages/mcp-server/dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(resolve(root, "packages/mcp-server/package.json"), "{}");
  writeFileSync(resolve(dist, "cli.js"), "");
  writeFileSync(resolve(dist, "capture-hook.js"), "");
  writeFileSync(resolve(dist, "codex-memory-hook.js"), "");
  if (includeGuidance) {
    mkdirSync(resolve(dist, "prompts"), { recursive: true });
    writeFileSync(
      resolve(dist, "prompts/codex-global-agent-guidance.md"),
      "# Koed Memory\n\nConsult Koed before substantive work.\n"
    );
  }
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of temps.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("Codex setup wrapper", () => {
  it("uses the packaged Windows runner for MCP and all seven Capture Hook events", () => {
    const app = "C:\\Program Files\\Koed & Co";
    const dist = app + "\\resources\\koed-runtime\\mcp-server\\dist";
    const options = {
      windowsLauncher:
        app + "\\resources\\windows-native\\koed-capture-hook.exe",
      nodeCommand: app + "\\Koed.exe",
      mcpName: "team-memory",
      mcpCliPath: dist + "\\cli.js",
      captureHookPath: dist + "\\capture-hook.js",
      koedHome: "D:\\test home\\\u65e5\u672c"
    };
    const block = renderCodexBlock(options);
    expect(block).toContain(
      `command = ${JSON.stringify(options.nodeCommand)}\nargs = [${JSON.stringify(options.mcpCliPath)}]`
    );
    expect(block).toContain(
      `KOED_HOME = ${JSON.stringify(options.koedHome)}\nELECTRON_RUN_AS_NODE = "1"`
    );
    const hooks = [...block.matchAll(/^type = "command"\ncommand = (.*)$/gm)];
    expect(hooks.map((match) => JSON.parse(match[1]!) as unknown)).toEqual(
      Array(7).fill(
        'C:/"Program Files/Koed & Co/resources/windows-native/koed-capture-hook.exe" --koed-home "D:/test home/\u65e5\u672c" --memory-tool mcp__team-memory__memory_answer'
      )
    );
    expect(block).toContain('matcher = "mcp__team-memory__memory_answer"');
    for (const path of ["D:\\%USERPROFILE%", "D:\\$home", "relative"]) {
      expect(() => renderCodexBlock({ ...options, koedHome: path })).toThrow(
        /Windows path/
      );
      expect(() =>
        renderCodexBlock({ ...options, windowsLauncher: path })
      ).toThrow(/Windows path/);
    }
  });

  it
    .skipIf(process.platform === "win32")
    .each(["success", "bootstrap", "core", "registration"])(
    "preserves core verification when Codex setup ends with %s",
    async (outcome) => {
      const root = tempDir();
      const verificationPath = resolve(root, "run/last-verification.json");
      mkdirSync(resolve(root, "run"), { recursive: true });
      const verification = JSON.stringify({
        ok: outcome !== "success",
        checkedAt: "2026-01-01T00:00:00.000Z",
        message: "Previous core verification"
      });
      writeFileSync(verificationPath, verification);

      const result = await runSetupCodex({
        environment: {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          POSTGRES_PASSWORD: "test-password"
        },
        spawnSync: () => spawnResult(outcome === "bootstrap" ? 1 : 0),
        provisionLocalApiToken: async () => {
          if (outcome === "core") throw new Error("Core setup failed");
          return { token: "core-token", reused: true, ownerUserId: "owner" };
        },
        registerAiClient: () => outcome !== "registration"
      });

      expect(result.ok).toBe(outcome === "success");
      expect(readFileSync(verificationPath, "utf8")).toBe(verification);
    }
  );

  it.skipIf(process.platform === "win32").each([true, false])(
    "preserves core verification after Codex repair (success: %s)",
    async (success) => {
      const root = tempDir();
      writeMcpRuntimeArtifacts(root);
      mkdirSync(resolve(root, "config"), { recursive: true });
      mkdirSync(resolve(root, "run"), { recursive: true });
      writeFileSync(
        resolve(root, "config/local-app-credential.json"),
        JSON.stringify({ apiToken: "desktop_token" })
      );
      const verificationPath = resolve(root, "run/last-verification.json");
      const verification = JSON.stringify({
        ok: !success,
        checkedAt: "2026-01-01T00:00:00.000Z",
        message: "Previous core verification"
      });
      writeFileSync(verificationPath, verification);

      const result = await repairCodexIntegration({
        environment: {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          CODEX_HOME: resolve(root, "codex")
        },
        resolveCodexExecutable: () => process.execPath,
        registerAiClient: () => success
      });

      expect(result.ok).toBe(success);
      expect(readFileSync(verificationPath, "utf8")).toBe(verification);
    }
  );

  it("removes only valid Koed-owned Codex block and preserves unrelated profile", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "codex");
    const mcpCli = resolve(root, "packages/mcp-server/dist/cli.js");
    const captureHook = resolve(
      root,
      "packages/mcp-server/dist/capture-hook.js"
    );
    mkdirSync(resolve(root, "packages/mcp-server/dist"), { recursive: true });
    writeFileSync(mcpCli, "");
    writeFileSync(captureHook, "");
    const configPath = resolve(root, "codex/config.toml");
    mkdirSync(codexHome, { recursive: true });
    const owned = renderCodexBlock({
      nodeCommand: "node",
      mcpName: "koed",
      mcpCliPath: mcpCli,
      captureHookPath: captureHook,
      koedHome: root
    });
    const original = `profile = "operator"\n${owned}other = true\n`;
    writeFileSync(configPath, original);
    const userInstructions =
      "# User rules  \nKeep this indentation:\n    exact\n";
    writeFileSync(
      resolve(codexHome, "AGENTS.md"),
      `${userInstructions}\n\n<!-- >>> koed-memory-guidance -->\nmanaged\n<!-- <<< koed-memory-guidance -->\n`,
      { mode: 0o640 }
    );

    const result = removeCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_HOME: codexHome,
        CODEX_CONFIG_PATH: configPath,
        MEMORY_NODE_COMMAND: "node"
      }
    });

    expect(result).toMatchObject({ ok: true, state: "healthy" });
    expect(readFileSync(configPath, "utf8")).toBe(
      'profile = "operator"\nother = true\n'
    );
    expect(readFileSync(resolve(codexHome, "AGENTS.md"), "utf8")).toBe(
      userInstructions
    );
  });

  it("fails Codex removal without mutating malformed or unexpected ownership block", async () => {
    const root = tempDir();
    const configPath = resolve(root, "codex/config.toml");
    mkdirSync(resolve(root, "codex"), { recursive: true });
    const original =
      'profile = "operator"\n# >>> koed\n[mcp_servers.other]\n# <<< koed\n';
    writeFileSync(configPath, original);

    const result = removeCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_CONFIG_PATH: configPath
      }
    });

    expect(result.ok).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  it("removes its generated configuration when runtime paths require escaping", async () => {
    const root = resolve(
      tempDir(),
      process.platform === "win32" ? "space \u00e9" : "space \u00e9\\path"
    );
    const codexHome = resolve(root, "codex profile");
    const configPath = resolve(codexHome, "config.toml");
    writeMcpRuntimeArtifacts(root);
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "core" })
    );
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(configPath, 'profile = "operator"\n');
    const environment = {
      KOED_HOME: root,
      KOED_REPO_ROOT: root,
      CODEX_HOME: codexHome,
      KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false"
    };
    writeFileSync(
      configPath,
      `profile = "operator"\n${renderCodexBlock({
        nodeCommand: "node",
        mcpName: "koed",
        mcpCliPath: resolve(root, "packages/mcp-server/dist/cli.js"),
        captureHookPath: resolve(
          root,
          "packages/mcp-server/dist/capture-hook.js"
        ),
        koedHome: root
      })}`
    );
    expect(readFileSync(configPath, "utf8")).toContain("capture-hook.js");
    const removed = removeCodexIntegration({ environment });
    expect(removed).toMatchObject({ ok: true, state: "healthy" });
    expect(readFileSync(configPath, "utf8")).toBe('profile = "operator"\n');
  });

  it("configures Codex directly from an injectable packaged runtime", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "codex");
    const mcpCli = resolve(root, "runtime/mcp-server/dist/cli.js");
    const captureHook = resolve(
      root,
      "runtime/mcp-server/dist/capture-hook.js"
    );
    mkdirSync(resolve(mcpCli, ".."), { recursive: true });
    writeFileSync(mcpCli, "");
    writeFileSync(captureHook, "");
    writeFileSync(resolve(mcpCli, "../codex-memory-hook.js"), "");
    const order: string[] = [];
    const runtime = () => {
      order.push("runtime");
      return {
        kind: "packaged",
        artifactSource: "explicit-override",
        root: resolve(root, "runtime"),
        apiEntry: "api",
        workerEntry: "worker",
        embeddingServiceEntry: "embedding",
        privacyServiceEntry: "privacy",
        mcpCli,
        localAiRuntime: "local-ai",
        captureHook,
        dbPackageRoot: "db",
        missing: []
      } as never;
    };
    const result = await setupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_HOME: codexHome,
        CODEX_CONFIG_PATH: resolve(codexHome, "config.toml"),
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath,
        KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false",
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/db",
        API_TOKEN_PEPPER: "pepper"
      },
      resolveRuntime: runtime,
      provisionLocalApiToken: async () => {
        order.push("provision");
        mkdirSync(resolve(root, "config"), { recursive: true });
        writeFileSync(
          resolve(root, "config/local-app-credential.json"),
          JSON.stringify({ apiToken: "core" })
        );
        return { token: "core", reused: false, ownerUserId: "owner" };
      },
      migrateCodex: () => ({ migrated: false }),
      resolveCodexExecutable: () => "/bin/sh",
      spawnSync: () => {
        order.push("bootstrap");
        return spawnResult();
      },
      registerAiClient: () => true
    });

    expect(result.ok).toBe(true);
    expect(order).not.toContain("bootstrap");
    expect(order.filter((entry) => entry === "runtime").length).toBeGreaterThan(
      1
    );
    expect(readFileSync(resolve(codexHome, "config.toml"), "utf8")).toContain(
      mcpCli
    );
  });

  it("contributor check accepts repaired configuration with legacy recall selections", async () => {
    const root = realpathSync(tempDir());
    const codexHome = resolve(root, "codex");
    const mcpCli = resolve(root, "packages/mcp-server/dist/cli.js");
    const captureHook = resolve(mcpCli, "../capture-hook.js");
    mkdirSync(resolve(mcpCli, ".."), { recursive: true });
    for (const artifact of [
      mcpCli,
      captureHook,
      resolve(mcpCli, "../codex-memory-hook.js")
    ])
      writeFileSync(artifact, "");
    mkdirSync(codexHome);
    const configPath = resolve(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "fixture-model"\n');
    const environment = {
      ...process.env,
      KOED_HOME: resolve(root, "koed"),
      KOED_REPO_ROOT: root,
      CODEX_HOME: codexHome,
      CODEX_CONFIG_PATH: configPath,
      MEMORY_NODE_COMMAND: process.execPath,
      MEMORY_API_TOKEN: "synthetic-setup-token",
      KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false"
    };
    for (const selection of ["1", "0"]) {
      const result = await repairCodexIntegration({
        environment: { ...environment, KOED_CODEX_STOP_DELIVERY: selection },
        resolveRuntime: () => ({ root, mcpCli, captureHook }) as never,
        resolveCodexExecutable: () => "/bin/sh",
        registerAiClient: () => true
      });
      expect(result.ok).toBe(true);
      const installed = readFileSync(configPath, "utf8");
      expect(installed).toContain('model = "fixture-model"');
      expect(() =>
        execFileSync(
          process.execPath,
          [
            resolve(
              import.meta.dirname,
              "../../../scripts/configure-codex.mjs"
            ),
            "--check"
          ],
          {
            cwd: root,
            env: { ...environment, KOED_CODEX_STOP_DELIVERY: selection }
          }
        )
      ).not.toThrow();
      expect(readFileSync(configPath, "utf8")).toBe(installed);
    }
  });

  it("installs task collection through packaged setup and repairs older owned configuration", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "codex");
    const mcpCli = resolve(root, "runtime/mcp-server/dist/cli.js");
    const captureHook = resolve(
      root,
      "runtime/mcp-server/dist/capture-hook.js"
    );
    mkdirSync(resolve(mcpCli, ".."), { recursive: true });
    writeFileSync(mcpCli, "");
    writeFileSync(captureHook, "");
    writeFileSync(resolve(mcpCli, "../codex-memory-hook.js"), "");
    const order: string[] = [];
    const runtime = () => {
      order.push("runtime");
      return {
        kind: "packaged",
        artifactSource: "explicit-override",
        root: resolve(root, "runtime"),
        apiEntry: "api",
        workerEntry: "worker",
        embeddingServiceEntry: "embedding",
        privacyServiceEntry: "privacy",
        mcpCli,
        localAiRuntime: "local-ai",
        captureHook,
        dbPackageRoot: "db",
        missing: []
      } as never;
    };
    const result = await setupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_HOME: codexHome,
        CODEX_CONFIG_PATH: resolve(codexHome, "config.toml"),
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath,
        KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false",
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/db",
        API_TOKEN_PEPPER: "pepper"
      },
      resolveRuntime: runtime,
      provisionLocalApiToken: async () => {
        order.push("provision");
        mkdirSync(resolve(root, "config"), { recursive: true });
        writeFileSync(
          resolve(root, "config/local-app-credential.json"),
          JSON.stringify({ apiToken: "core" })
        );
        return { token: "core", reused: false, ownerUserId: "owner" };
      },
      migrateCodex: () => ({ migrated: false }),
      resolveCodexExecutable: () => "/bin/sh",
      spawnSync: () => {
        order.push("bootstrap");
        return spawnResult();
      },
      registerAiClient: () => true
    });

    expect(result.ok).toBe(true);
    const configPath = resolve(codexHome, "config.toml");
    const installed = readFileSync(configPath, "utf8");
    for (const tool of [
      "memory_answer",
      "memory_answer_result",
      "memory_answer_cancel",
      "memory_workspaces"
    ]) {
      expect(installed).toContain(
        `[mcp_servers.koed.tools.${tool}]\napproval_mode = "approve"`
      );
    }
    expect((installed.match(/capture-hook\.js/g) ?? []).length).toBe(7);
    expect(installed).toContain(
      '[[hooks.PreToolUse]]\nmatcher = "mcp__koed__memory_answer"'
    );
    const base = {
      KOED_HOME: root,
      KOED_REPO_ROOT: root,
      CODEX_HOME: codexHome,
      KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false"
    };
    const repair = async (selection?: string) =>
      await repairCodexIntegration({
        environment: {
          ...base,
          ...(selection ? { KOED_CODEX_STOP_DELIVERY: selection } : {})
        },
        resolveRuntime: runtime,
        resolveCodexExecutable: () => "/bin/sh",
        registerAiClient: () => true
      });
    expect((await repair()).ok).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(installed);
    expect((await repair("0")).ok).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(installed);
    writeFileSync(
      configPath,
      'model = "user-model"\n\n# >>> koed\n[mcp_servers.koed.env]\nKOED_CODEX_STOP_DELIVERY = "1"\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "node codex-memory-hook.js"\ntimeout = 305\n# <<< koed\n'
    );
    expect((await repair()).ok).toBe(true);
    const upgraded = readFileSync(configPath, "utf8");
    expect(upgraded).toContain('model = "user-model"');
    expect(upgraded).toContain("[mcp_servers.koed.tools.memory_answer_result]");
    const stopGroups = upgraded
      .split(/(?=^\[\[hooks\.[A-Za-z]+\]\])/m)
      .filter((group) => group.startsWith("[[hooks.Stop]]"));
    expect(stopGroups).toHaveLength(1);
    expect(stopGroups[0]).toContain("capture-hook.js");
    expect(stopGroups[0]).toContain("timeout = 30");
    rmSync(resolve(mcpCli, "../codex-memory-hook.js"));
    expect((await repair("1")).ok).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(upgraded);

    expect(order).not.toContain("bootstrap");
    expect(order.filter((entry) => entry === "runtime").length).toBeGreaterThan(
      1
    );
    expect(readFileSync(resolve(codexHome, "config.toml"), "utf8")).toContain(
      mcpCli
    );
  });

  it("leaves the Codex profile unchanged when Windows setup is unavailable", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "codex & %TEMP%!");
    const koedHome = resolve(root, "koed & %TEMP%!");
    const configPath = resolve(codexHome, "config.toml");
    const instructionsPath = resolve(codexHome, "AGENTS.md");
    mkdirSync(codexHome, { recursive: true });
    const original = Buffer.from('profile = "operator"\r\n');
    const instructions = Buffer.from("Operator instructions\r\n");
    writeFileSync(configPath, original);
    writeFileSync(instructionsPath, instructions);
    const environment = {
      KOED_HOME: koedHome,
      KOED_REPO_ROOT: root,
      CODEX_HOME: codexHome
    };
    const resolveRuntime = vi.fn(() => {
      throw new Error("unexpected runtime resolution");
    });
    const provisionLocalApiToken = vi.fn(async () => {
      throw new Error("unexpected credential provisioning");
    });
    const registerAiClient = vi.fn(() => {
      throw new Error("unexpected registration");
    });
    const credentialAvailable = vi.fn(() => true);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      for (const result of [
        await repairCodexIntegration({
          environment,
          resolveRuntime,
          registerAiClient
        }),
        await setupCodex({
          environment,
          resolveRuntime,
          provisionLocalApiToken,
          registerAiClient
        }),
        configureCodexIntegrationForRemoteBackend({
          environment,
          apiUrl: "http://localhost:43300",
          credentialAvailable,
          resolveRuntime,
          registerAiClient
        })
      ]) {
        expect(result).toMatchObject({ ok: false, state: "needs_attention" });
        expect(result.error).toContain("Capture Hook");
        expect(readFileSync(configPath)).toEqual(original);
        expect(readFileSync(instructionsPath)).toEqual(instructions);
        expect(existsSync(koedHome)).toBe(false);
      }
      expect(resolveRuntime).not.toHaveBeenCalled();
      expect(provisionLocalApiToken).not.toHaveBeenCalled();
      expect(registerAiClient).not.toHaveBeenCalled();
      expect(credentialAvailable).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("stores the resolved absolute Codex path after setup", async () => {
    const root = tempDir();
    const bin = resolve(root, "bin");
    const codex = resolve(bin, "codex");
    mkdirSync(bin, { recursive: true });
    writeFileSync(codex, "#!/bin/sh\n");
    chmodSync(codex, 0o755);

    const result = await setupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/db",
        API_TOKEN_PEPPER: "pepper",
        PATH: bin
      },
      resolveRuntime: (paths) =>
        ({
          kind: "source",
          artifactSource: "source-checkout",
          root: paths.repoRoot,
          apiEntry: "api",
          workerEntry: "worker",
          embeddingServiceEntry: "embedding",
          privacyServiceEntry: "privacy",
          mcpCli: "mcp",
          localAiRuntime: "local-ai",
          captureHook: "capture",
          dbPackageRoot: "db",
          missing: []
        }) as never,
      provisionLocalApiToken: async () => ({
        token: "core",
        reused: false,
        ownerUserId: "owner"
      }),
      migrateCodex: () => ({ migrated: false }),
      spawnSync: () => spawnResult()
    });

    expect(result.ok).toBe(true);
    expect(
      JSON.parse(
        readFileSync(resolve(root, "config/ai-client-instances.json"), "utf8")
      )
    ).toMatchObject({
      instances: [
        {
          instanceId: "codex.default",
          executablePath: codex
        }
      ]
    });
  });

  it("keeps core healthy when legacy Codex migration lacks optional executable", async () => {
    const root = tempDir();
    const codexConfig = resolve(root, "codex/config.toml");
    mkdirSync(resolve(root, "codex"), { recursive: true });
    writeFileSync(codexConfig, "# >>> koed\n# <<< koed\n");
    const result = await setupCore({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/db",
        API_TOKEN_PEPPER: "pepper",
        CODEX_CONFIG_PATH: codexConfig,
        MEMORY_CODEX_APP_SERVER_BINARY: resolve(root, "missing-codex"),
        PATH: resolve(root, "missing-bin")
      },
      resolveRuntime: (paths) => ({
        kind: "packaged",
        artifactSource: "explicit-override",
        root: paths.repoRoot,
        apiEntry: "api",
        workerEntry: "worker",
        embeddingServiceEntry: "embedding",
        privacyServiceEntry: "privacy",
        mcpCli: "mcp",
        localAiRuntime: "local-ai",
        captureHook: "capture",
        dbPackageRoot: "db",
        missing: []
      }),
      provisionLocalApiToken: async () => ({
        token: "core",
        reused: false,
        ownerUserId: "owner"
      })
    });

    expect(result.ok).toBe(true);
    expect(result.stderr).toContain(
      "Skipped legacy Codex registration migration"
    );
  });

  it("uses the effective API Token pepper for bundled-local core setup", async () => {
    const scenarios = [
      {
        environmentPepper: "operator-pepper",
        repoPepper: "repo-pepper",
        expectedPepper: "operator-pepper"
      },
      {
        repoPepper: "repo-pepper",
        expectedPepper: "repo-pepper"
      },
      {
        databaseUrl: "postgres://operator/explicit",
        expectedPepper: "persisted-pepper"
      },
      {
        databasePassword: "operator-password",
        expectedPepper: "persisted-pepper"
      }
    ];

    for (const scenario of scenarios) {
      const root = tempDir();
      writeRuntimeState(root);
      writeLocalPorts(root);
      writeLocalSecrets(root, {
        POSTGRES_PASSWORD: "database-password",
        API_TOKEN_PEPPER: "persisted-pepper"
      });
      writeFileSync(
        resolve(root, ".env"),
        [
          "KOED_RUNTIME_MODE=local-personal",
          "KOED_DEPENDENCY_MODE=bundled-local",
          "POSTGRES_HOST_PORT=15432",
          ...(scenario.repoPepper
            ? [`API_TOKEN_PEPPER=${scenario.repoPepper}`]
            : [])
        ].join("\n")
      );
      let provisionedWithPepper: string | undefined;
      let databaseUrl: string | undefined;

      const result = await setupCore({
        environment: {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          KOED_RUNTIME_MODE: "local-personal",
          KOED_DEPENDENCY_MODE: "bundled-local",
          KOED_AUTO_PORTS: "1",
          ...(scenario.databaseUrl
            ? { DATABASE_URL: scenario.databaseUrl }
            : {}),
          ...(scenario.databasePassword
            ? { POSTGRES_PASSWORD: scenario.databasePassword }
            : {}),
          ...(scenario.environmentPepper
            ? { API_TOKEN_PEPPER: scenario.environmentPepper }
            : {})
        },
        resolveRuntime: (paths) =>
          ({
            kind: "source",
            artifactSource: "source-checkout",
            root: paths.repoRoot,
            apiEntry: "api",
            workerEntry: "worker",
            embeddingServiceEntry: "embedding",
            privacyServiceEntry: "privacy",
            mcpCli: "mcp",
            localAiRuntime: "local-ai",
            captureHook: "capture",
            dbPackageRoot: "db",
            missing: []
          }) as never,
        provisionLocalApiToken: async (_paths, _runtime, environment) => {
          provisionedWithPepper = environment.API_TOKEN_PEPPER;
          databaseUrl = environment.DATABASE_URL;
          return { token: "core", reused: false, ownerUserId: "owner" };
        },
        migrateCodex: () => ({ migrated: false })
      });

      expect(result.ok).toBe(true);
      expect(provisionedWithPepper).toBe(scenario.expectedPepper);
      if (scenario.databaseUrl) {
        expect(databaseUrl).toBe(scenario.databaseUrl);
      } else {
        expect(new URL(databaseUrl!).port).toBe("45432");
      }
    }
  });

  it("migrates existing Koed marker without changing Codex profile bytes", async () => {
    const root = tempDir();
    const codexConfig = resolve(root, "codex/config.toml");
    mkdirSync(resolve(root, "codex"), { recursive: true });
    const profile = '# >>> koed\n# <<< koed\nprofile = "operator"\n';
    writeFileSync(codexConfig, profile);
    const result = await setupCore({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/db",
        API_TOKEN_PEPPER: "pepper",
        CODEX_CONFIG_PATH: codexConfig,
        MEMORY_CODEX_APP_SERVER_BINARY: "/bin/sh",
        PATH: "/bin"
      },
      resolveRuntime: (paths) => ({
        kind: "packaged",
        artifactSource: "explicit-override",
        root: paths.repoRoot,
        apiEntry: "api",
        workerEntry: "worker",
        embeddingServiceEntry: "embedding",
        privacyServiceEntry: "privacy",
        mcpCli: "mcp",
        localAiRuntime: "local-ai",
        captureHook: "capture",
        dbPackageRoot: "db",
        missing: []
      }),
      provisionLocalApiToken: async () => ({
        token: "core",
        reused: false,
        ownerUserId: "owner"
      })
    });

    expect(result.ok).toBe(true);
    expect(readFileSync(codexConfig, "utf8")).toBe(profile);
    expect(
      readFileSync(resolve(root, "config/ai-client-instances.json"), "utf8")
    ).toContain("codex.default");
  });
  it("passes repo env and requested environment to bootstrap", async () => {
    const root = tempDir();
    const calls: Array<{
      command: string;
      args: string[];
      env?: NodeJS.ProcessEnv;
    }> = [];

    const result = await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        MEMORY_API_URL: "http://localhost:3999",
        POSTGRES_PASSWORD: "test-password"
      },
      spawnSync: (command, args, options) => {
        calls.push({ command, args, env: options?.env });
        return spawnResult();
      },
      now: () => new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.ok).toBe(true);
    expect(result.apiUrl).toBe("http://localhost:3999");
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    expect(call!.command).toBe(process.execPath);
    expect(call!.args[0]).toBe(resolve(root, "scripts/clients-bootstrap.mjs"));
    expect(call!.env?.KOED_HOME).toBe(root);
    expect(call!.env?.KOED_SERVER_MANAGED).toBe("1");
    expect(call!.env?.KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED).toBe("true");
  });

  it("persists an explicit global memory guidance opt-out", async () => {
    const root = tempDir();
    const calls: Array<NodeJS.ProcessEnv | undefined> = [];

    const result = await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED: "false",
        POSTGRES_PASSWORD: "test-password"
      },
      spawnSync: (_command, _args, options) => {
        calls.push(options?.env);
        return spawnResult();
      }
    });

    expect(result.ok).toBe(true);
    expect(calls[0]?.KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED).toBe("false");
    expect(
      JSON.parse(readFileSync(resolve(root, "config/server.json"), "utf8"))
    ).toMatchObject({ codexGlobalMemoryGuidanceEnabled: false });
  });

  it("persists the token created by bootstrap and redacts it from JSON output", async () => {
    const root = tempDir();
    writeFileSync(resolve(root, ".env"), "MEMORY_API_TOKEN=old_token\n");

    const result = await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/db",
        EMBEDDING_SERVICE_URL: "http://operator:8000",
        MEMORY_API_TOKEN: "old_token"
      },
      spawnSync: () => {
        writeFileSync(resolve(root, ".env"), "MEMORY_API_TOKEN=new_token\n");
        return spawnResult(0, "Created token.\nToken: new_token\nDone.");
      }
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toContain("Token: <redacted>");
    expect(result.stdout).not.toContain("new_token");
    expect(
      JSON.parse(
        readFileSync(resolve(root, "config/local-app-credential.json"), "utf8")
      )
    ).toMatchObject({ apiToken: "new_token", source: "repo-env" });
  });

  it("uses active runtime URLs when setup is run without auto-port environment", async () => {
    const root = tempDir();
    writeLocalSecrets(root, { POSTGRES_PASSWORD: "test-password" });
    mkdirSync(resolve(root, "run"), { recursive: true });
    writeFileSync(
      resolve(root, "run/koed-server.json"),
      JSON.stringify({
        pid: process.pid,
        startedAt: "2026-01-01T00:00:00.000Z",
        repoRoot: root,
        apiUrl: "http://localhost:43300",
        services: []
      })
    );
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    const result = await runSetupCodex({
      environment: { KOED_HOME: root, KOED_REPO_ROOT: root },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      },
      now: () => new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.ok).toBe(true);
    expect(result.apiUrl).toBe("http://localhost:43300");
    expect(calls[0]?.env?.MEMORY_API_URL).toBe("http://localhost:43300");
  });

  it.each([".env", "operator.env"])(
    "inherits bundled-local ports and the password from %s",
    async (profile) => {
      const root = tempDir();
      writeRuntimeState(root);
      writeLocalPorts(root);
      writeLocalSecrets(root, {
        API_TOKEN_PEPPER: "fixture-pepper",
        // Prior releases could store an unused password alongside a source .env.
        ...(profile === ".env" ? { POSTGRES_PASSWORD: "unused" } : {})
      });
      const path = resolve(root, profile);
      writeFileSync(
        path,
        [
          "DATABASE_URL=postgres://external:external@localhost:15432/koed",
          "POSTGRES_HOST_PORT=15432",
          "POSTGRES_PASSWORD=developer-password"
        ].join("\n")
      );
      const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

      const result = await runSetupCodex({
        environment: {
          KOED_HOME: root,
          KOED_REPO_ROOT: root,
          ...(profile !== ".env" ? { KOED_ENV_PATH: path } : {})
        },
        spawnSync: (_command, _args, options) => {
          calls.push({ env: options?.env });
          return spawnResult();
        }
      });

      expect(result.ok, result.error).toBe(true);
      expect(calls[0]?.env?.KOED_DEPENDENCY_MODE).toBe("bundled-local");
      expect(calls[0]?.env?.POSTGRES_HOST_PORT).toBe("45432");
      expect(calls[0]?.env?.DATABASE_URL).toBe(
        "postgres://koed:developer-password@127.0.0.1:45432/koed"
      );
    }
  );

  it("uses persisted packaged Postgres password with URL encoding", async () => {
    vi.spyOn(appRuntime, "resolveKoedAppRuntimeExecution").mockReturnValue(
      "packaged"
    );
    const root = tempDir();
    writeRuntimeState(root);
    writeLocalPorts(root);
    writeLocalSecrets(root, { POSTGRES_PASSWORD: "pa:ss/@ word%?" });
    writeFileSync(
      resolve(root, ".env"),
      "DATABASE_URL=postgres://stale/stale\nPOSTGRES_PASSWORD=stale-password\n"
    );
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    await runSetupCodex({
      environment: { KOED_HOME: root, KOED_REPO_ROOT: root },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      }
    });

    expect(calls[0]?.env?.POSTGRES_PASSWORD).toBe("pa:ss/@ word%?");
    expect(calls[0]?.env?.DATABASE_URL).toBe(
      "postgres://koed:pa%3Ass%2F%40%20word%25%3F@127.0.0.1:45432/koed"
    );
  });

  it("prefers explicit bundled-local database overrides", async () => {
    const root = tempDir();
    writeRuntimeState(root);
    writeLocalPorts(root);
    writeLocalSecrets(root, { API_TOKEN_PEPPER: "unrelated-pepper" });
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        POSTGRES_HOST_PORT: "55432",
        POSTGRES_PASSWORD: "explicit:p@ss"
      },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      }
    });

    expect(calls[0]?.env?.DATABASE_URL).toBe(
      "postgres://koed:explicit%3Ap%40ss@127.0.0.1:55432/koed"
    );
  });

  it("preserves an explicit DATABASE_URL without reading persisted secrets", async () => {
    const root = tempDir();
    writeRuntimeState(root);
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(resolve(root, "config/local-service-secrets.json"), "{");
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    const result = await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/explicit"
      },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      }
    });

    expect(result.ok).toBe(true);
    expect(calls[0]?.env?.DATABASE_URL).toBe("postgres://operator/explicit");
  });

  it("keeps explicit external setup isolated from bundled-local state", async () => {
    const root = tempDir();
    writeRuntimeState(root);
    writeLocalPorts(root);
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(resolve(root, "config/local-service-secrets.json"), "{");
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    const result = await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_DEPENDENCY_MODE: "external",
        DATABASE_URL: "postgres://operator/external"
      },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      }
    });

    expect(result.ok).toBe(true);
    expect(calls[0]?.env?.KOED_DEPENDENCY_MODE).toBe("external");
    expect(calls[0]?.env?.DATABASE_URL).toBe("postgres://operator/external");
    expect(calls[0]?.env?.POSTGRES_HOST_PORT).toBeUndefined();
  });

  it.each([
    ["invalid JSON", "{"],
    ["invalid secret shape", JSON.stringify({ POSTGRES_PASSWORD: 42 })]
  ])(
    "fails before bootstrap for persisted secrets with %s",
    async (_case, value) => {
      const root = tempDir();
      writeRuntimeState(root);
      mkdirSync(resolve(root, "config"), { recursive: true });
      writeFileSync(resolve(root, "config/local-service-secrets.json"), value);
      let spawnCalls = 0;

      const result = await runSetupCodex({
        environment: { KOED_HOME: root, KOED_REPO_ROOT: root },
        spawnSync: () => {
          spawnCalls += 1;
          return spawnResult();
        }
      });

      expect(result.ok).toBe(false);
      expect(result.state).toBe("needs_attention");
      expect(result.error).toContain("local-service-secrets.json");
      expect(result.error).toContain("malformed");
      expect(result.action).toContain("Preserve");
      expect(spawnCalls).toBe(0);
    }
  );

  it("fails before bootstrap when persisted Postgres password is missing", async () => {
    const root = tempDir();
    writeRuntimeState(root);
    writeLocalSecrets(root, { API_TOKEN_PEPPER: "unrelated-pepper" });
    let spawnCalls = 0;

    const result = await runSetupCodex({
      environment: { KOED_HOME: root, KOED_REPO_ROOT: root },
      spawnSync: () => {
        spawnCalls += 1;
        return spawnResult();
      }
    });

    expect(result.ok).toBe(false);
    expect(result.state).toBe("needs_attention");
    expect(result.error).toContain("missing required POSTGRES_PASSWORD");
    expect(result.action).toContain("local-service-secrets.json");
    expect(spawnCalls).toBe(0);
  });

  it("requires the existing bundled-local credential when no store exists", async () => {
    const root = tempDir();
    writeRuntimeState(root);
    let spawnCalls = 0;
    const result = await runSetupCodex({
      environment: { KOED_HOME: root, KOED_REPO_ROOT: root },
      spawnSync: () => {
        spawnCalls += 1;
        return spawnResult();
      }
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("credential is unavailable");
    expect(result.action).toContain("restore the original credential");
    expect(spawnCalls).toBe(0);
  });

  it("does not propagate unrelated persisted service secrets", async () => {
    const root = tempDir();
    writeRuntimeState(root);
    writeLocalSecrets(root, {
      POSTGRES_PASSWORD: "persisted-password",
      API_DATA_ENCRYPTION_KEY: "persisted-encryption-key",
      API_TOKEN_PEPPER: "persisted-token-pepper",
      EMBEDDING_SERVICE_TOKEN: "persisted-embedding-token"
    });
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    await runSetupCodex({
      environment: { KOED_HOME: root, KOED_REPO_ROOT: root },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      }
    });

    expect(calls[0]?.env?.POSTGRES_PASSWORD).toBe("persisted-password");
    expect(calls[0]?.env?.API_DATA_ENCRYPTION_KEY).not.toBe(
      "persisted-encryption-key"
    );
    expect(calls[0]?.env?.API_TOKEN_PEPPER).not.toBe("persisted-token-pepper");
    expect(calls[0]?.env?.EMBEDDING_SERVICE_TOKEN).not.toBe(
      "persisted-embedding-token"
    );
  });

  it("ignores structurally invalid persisted runtime state", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, "run"), { recursive: true });
    writeFileSync(
      resolve(root, "run/koed-server.json"),
      JSON.stringify({ dependencyMode: "bundled-local" })
    );
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    const result = await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        DATABASE_URL: "postgres://operator/external"
      },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      }
    });

    expect(result.ok).toBe(true);
    expect(calls[0]?.env?.KOED_DEPENDENCY_MODE).toBeUndefined();
    expect(calls[0]?.env?.DATABASE_URL).toBe("postgres://operator/external");
  });

  it("ignores valid bundled-local runtime state when its PID is dead", async () => {
    const root = tempDir();
    writeRuntimeState(root, "bundled-local", 424_242);
    writeLocalPorts(root);
    writeLocalSecrets(root, { POSTGRES_PASSWORD: "old-bundled-password" });
    writeFileSync(
      resolve(root, ".env"),
      [
        "MEMORY_API_URL=https://repo-api.example.test",
        "DATABASE_URL=postgres://repository/external",
        "POSTGRES_HOST_PORT=15432",
        "POSTGRES_PASSWORD=repository-password"
      ].join("\n")
    );
    writeFileSync(
      resolve(root, "config/server.json"),
      JSON.stringify({ runtimeMode: "external", dependencyMode: "external" })
    );
    const runtimeStatePath = resolve(root, "run/koed-server.json");
    const staleRuntimeState = readFileSync(runtimeStatePath, "utf8");
    const checkedPids: number[] = [];
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];

    const result = await runSetupCodex({
      environment: { KOED_HOME: root, KOED_REPO_ROOT: root },
      checkPid: (pid) => {
        checkedPids.push(pid);
        return false;
      },
      spawnSync: (_command, _args, options) => {
        calls.push({ env: options?.env });
        return spawnResult();
      }
    });

    expect(result.ok).toBe(true);
    expect(checkedPids).toEqual([424_242, 424_242]);
    expect(result.apiUrl).toBe("https://repo-api.example.test");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.env?.DATABASE_URL).toBe("postgres://repository/external");
    expect(calls[0]?.env?.POSTGRES_HOST_PORT).toBe("15432");
    expect(calls[0]?.env?.POSTGRES_PASSWORD).toBe("repository-password");
    expect(calls[0]?.env?.MEMORY_API_URL).toBe("https://repo-api.example.test");
    expect(readFileSync(runtimeStatePath, "utf8")).toBe(staleRuntimeState);
  });

  it("returns actionable failure JSON on bootstrap error", async () => {
    const root = tempDir();
    const result = await runSetupCodex({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        POSTGRES_PASSWORD: "test-password"
      },
      spawnSync: () => spawnResult(2, "", "bad"),
      now: () => new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.ok).toBe(false);
    expect(result.state).toBe("needs_attention");
    expect(result.stderr).toBe("bad");
    expect(result.action).toContain("rerun koed setup codex --json");
  });

  it("repairs Codex using the active Desktop API Token", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeMcpRuntimeArtifacts(root);
    const codexConfigPath = resolve(root, "codex.toml");

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_AUTO_PORTS: "1",
        API_HOST_PORT: "43300",
        CODEX_CONFIG_PATH: codexConfigPath,
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath
      },
      now: () => new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.ok).toBe(true);
    expect(result.apiUrl).toBe("http://localhost:43300");
    expect(result.command).toBe(`write Codex config using ${root}`);
    expect(result.stdout).toContain("Codex integration configured.");
    expect(result.stdout).toContain(
      `Wrote Codex MCP config: ${codexConfigPath}`
    );
    expect(readFileSync(codexConfigPath, "utf8")).not.toContain("--config");
    expect(readFileSync(codexConfigPath, "utf8")).toContain(
      `\\"--koed-home\\" \\"${root}\\"`
    );
    expect(readFileSync(resolve(root, "AGENTS.md"), "utf8")).toContain(
      "Consult Koed before substantive work."
    );
    expect(readFileSync(codexConfigPath, "utf8")).toContain(
      '[mcp_servers.koed.tools.memory_answer]\napproval_mode = "approve"'
    );
    expect(readFileSync(codexConfigPath, "utf8")).toContain(
      '[mcp_servers.koed.tools.memory_workspaces]\napproval_mode = "approve"'
    );
    expect(() =>
      readFileSync(resolve(root, "run/last-verification.json"), "utf8")
    ).toThrow();
  });

  it("leaves Codex profile untouched when executable is missing", async () => {
    const root = tempDir();
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeMcpRuntimeArtifacts(root);
    const codexConfigPath = resolve(root, "codex.toml");
    const profile = '[mcp_servers.other]\ncommand = "other"\n';
    writeFileSync(codexConfigPath, profile);

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_CONFIG_PATH: codexConfigPath,
        MEMORY_CODEX_APP_SERVER_BINARY: resolve(root, "missing-codex"),
        PATH: ""
      },
      now: () => new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("AI Client executable was not found");
    expect(readFileSync(codexConfigPath, "utf8")).toBe(profile);
    expect(() =>
      readFileSync(resolve(root, "config/ai-client-instances.json"), "utf8")
    ).toThrow();
  });

  it("rolls back Codex profile when registry registration fails", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "isolated-codex");
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeMcpRuntimeArtifacts(root);
    const codexConfigPath = resolve(root, "codex.toml");
    const profile = '[mcp_servers.other]\ncommand = "other"\n';
    writeFileSync(codexConfigPath, profile, { mode: 0o640 });
    mkdirSync(codexHome, { recursive: true });
    const userInstructions = "# Existing User instructions  \n    exact\n";
    writeFileSync(resolve(codexHome, "AGENTS.md"), userInstructions, {
      mode: 0o640
    });

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_HOME: codexHome,
        CODEX_CONFIG_PATH: codexConfigPath,
        MEMORY_CODEX_APP_SERVER_BINARY: "/bin/sh"
      },
      registerAiClient: () => false
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("registration failed");
    expect(readFileSync(codexConfigPath, "utf8")).toBe(profile);
    expect(readFileSync(resolve(codexHome, "AGENTS.md"), "utf8")).toBe(
      userInstructions
    );
  });

  it("writes isolated device configuration beneath CODEX_HOME", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "isolated-codex");
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeMcpRuntimeArtifacts(root);

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        KOED_AUTO_PORTS: "1",
        API_HOST_PORT: "43300",
        CODEX_HOME: codexHome,
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath
      },
      now: () => new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.ok).toBe(true);
    expect(
      readFileSync(resolve(codexHome, "config.toml"), "utf8")
    ).not.toContain("MEMORY_API_URL");
    expect(
      readFileSync(resolve(codexHome, "config.toml"), "utf8")
    ).not.toContain("MEMORY_API_TOKEN");
    expect(readFileSync(resolve(codexHome, "config.toml"), "utf8")).toContain(
      `\\"--koed-home\\" \\"${root}\\"`
    );
    expect(readFileSync(resolve(codexHome, "AGENTS.md"), "utf8")).toContain(
      "Consult Koed before substantive work."
    );
  });

  it("repair honors the persisted global memory guidance opt-out", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "isolated-codex");
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeFileSync(
      resolve(root, "config/server.json"),
      JSON.stringify({ codexGlobalMemoryGuidanceEnabled: false })
    );
    writeMcpRuntimeArtifacts(root, false);
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      resolve(codexHome, "AGENTS.md"),
      "# User rules\n\n<!-- >>> koed-memory-guidance -->\nold\n<!-- <<< koed-memory-guidance -->\n"
    );

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_HOME: codexHome,
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath
      }
    });

    expect(result.ok).toBe(true);
    expect(readFileSync(resolve(codexHome, "AGENTS.md"), "utf8")).toBe(
      "# User rules"
    );
  });

  it("fails closed without rewriting malformed global instructions", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "isolated-codex");
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeMcpRuntimeArtifacts(root);
    mkdirSync(codexHome, { recursive: true });
    const malformed =
      "# User rules\n\n<!-- >>> koed-memory-guidance -->\nbroken\n";
    writeFileSync(resolve(codexHome, "AGENTS.md"), malformed);

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_HOME: codexHome,
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath
      }
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("malformed Koed guidance markers");
    expect(readFileSync(resolve(codexHome, "AGENTS.md"), "utf8")).toBe(
      malformed
    );
    expect(() => readFileSync(resolve(codexHome, "config.toml"))).toThrow();
  });

  it("uses the supervisor credential for an active automatic-port runtime", async () => {
    const root = tempDir();
    const codexHome = resolve(root, "isolated-codex");
    writeRuntimeState(root, "bundled-local", process.pid, true);
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeFileSync(resolve(root, ".env"), "MEMORY_API_TOKEN=repo_token\n");
    writeMcpRuntimeArtifacts(root);

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_HOME: codexHome,
        MEMORY_API_URL: "http://localhost:3300",
        KOED_AUTO_PORTS: "0",
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath
      },
      now: () => new Date("2026-01-01T00:00:00.000Z")
    });

    expect(result.ok).toBe(true);
    expect(
      readFileSync(resolve(codexHome, "config.toml"), "utf8")
    ).not.toContain("MEMORY_API_TOKEN");
    expect(
      readFileSync(resolve(codexHome, "config.toml"), "utf8")
    ).not.toContain("MEMORY_API_URL");
    expect(
      readFileSync(resolve(codexHome, "config.toml"), "utf8")
    ).not.toContain("repo_token");
  });

  it("repairs Codex using current configuration when runtime state is stale", async () => {
    const root = tempDir();
    writeRuntimeState(root, "bundled-local", 424_242);
    writeFileSync(
      resolve(root, ".env"),
      "MEMORY_API_URL=https://external.example.test\n"
    );
    mkdirSync(resolve(root, "config"), { recursive: true });
    writeFileSync(
      resolve(root, "config/local-app-credential.json"),
      JSON.stringify({ apiToken: "desktop_token" })
    );
    writeMcpRuntimeArtifacts(root);
    const codexConfigPath = resolve(root, "codex.toml");
    const checkedPids: number[] = [];

    const result = await repairCodexIntegration({
      environment: {
        KOED_HOME: root,
        KOED_REPO_ROOT: root,
        CODEX_CONFIG_PATH: codexConfigPath,
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath
      },
      checkPid: (pid) => {
        checkedPids.push(pid);
        return false;
      }
    });

    expect(result.ok).toBe(true);
    expect(checkedPids).toEqual([424_242]);
    expect(result.apiUrl).toBe("https://external.example.test");
    expect(readFileSync(codexConfigPath, "utf8")).not.toContain(
      "MEMORY_API_URL"
    );
    expect(readFileSync(codexConfigPath, "utf8")).not.toContain(
      "http://localhost:43300"
    );
  });
});
