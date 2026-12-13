import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeCliInvocation } from "@koed-labs/shared";
import {
  migrateKoedOwnedCodexRegistration,
  migrateKoedOwnedCodexRegistrationBestEffort,
  registerExplicitAiClient,
  resolveCodexExecutablePath,
  resolveExecutablePath
} from "./ai-client-registry.js";

const homes: string[] = [];
const home = () => {
  const value = mkdtempSync(resolve(tmpdir(), "koed-registry-"));
  homes.push(value);
  return value;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const value of homes.splice(0))
    rmSync(value, { recursive: true, force: true });
});

describe("AI Client instance registry", () => {
  it.skipIf(process.platform !== "win32")(
    "registers and runs the Windows npm entry with literal arguments",
    () => {
      const root = home();
      const bin = resolve(root, "codex & %TEMP%! \u00e9");
      const entry = resolve(bin, "node_modules/@openai/codex/bin/codex.js");
      mkdirSync(resolve(entry, ".."), { recursive: true });
      writeFileSync(resolve(bin, "codex.cmd"), "@echo off\r\n");
      writeFileSync(
        entry,
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n"
      );
      const environment = { KOED_HOME: root, PATH: bin };
      const executablePath = resolveCodexExecutablePath(environment);
      expect(
        registerExplicitAiClient({
          environment,
          driverId: "codex",
          displayName: "Codex",
          executablePath
        })
      ).toBe(true);
      const registry = JSON.parse(
        readFileSync(resolve(root, "config/ai-client-instances.json"), "utf8")
      ) as { instances: Array<{ executablePath: string }> };
      expect(registry.instances[0]?.executablePath).toBe(entry);
      const args = ["space & pipe |", "%TEMP%!", "\u00e9", 'quote"and\\slash'];
      const invocation = nodeCliInvocation(executablePath, args);
      const result = execFileSync(invocation.command, invocation.args, {
        encoding: "utf8"
      });
      expect(JSON.parse(result)).toEqual(args);
    }
  );

  it("discovers a Windows npm Codex Node entry through an isolated PATH", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const bin = resolve(home(), "space \u00e9");
    const entry = resolve(bin, "node_modules/@openai/codex/bin/codex.js");
    mkdirSync(resolve(entry, ".."), { recursive: true });
    writeFileSync(resolve(bin, "codex.cmd"), "@echo off\r\n", { mode: 0o755 });
    writeFileSync(entry, "", { mode: 0o755 });
    expect(resolveCodexExecutablePath({ PATH: bin })).toBe(entry);
    expect(resolveCodexExecutablePath({ Path: bin })).toBe(entry);
  });

  it("finds the Windows desktop CLI only after PATH and respects explicit selections", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const root = home();
    const desktop = resolve(root, "OpenAI/Codex/bin/codex.exe");
    mkdirSync(resolve(desktop, ".."), { recursive: true });
    writeFileSync(desktop, "", { mode: 0o755 });
    const env = { LOCALAPPDATA: root, PATH: root };
    expect(resolveCodexExecutablePath(env)).toBe(desktop);
    const cli = resolve(root, "codex.exe");
    writeFileSync(cli, "", { mode: 0o755 });
    expect(resolveCodexExecutablePath(env)).toBe(cli);
    expect(() =>
      resolveCodexExecutablePath({
        ...env,
        MEMORY_CODEX_APP_SERVER_BINARY: "unavailable.exe"
      })
    ).toThrow("not found");
  });

  it("rejects a Windows npm shim without a usable Node entry", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const bin = home();
    writeFileSync(resolve(bin, "codex.cmd"), "@echo off\r\n", { mode: 0o755 });
    expect(() => resolveCodexExecutablePath({ PATH: bin })).toThrow(
      "no usable Node entry point"
    );
  });

  it("discovers a project-local Windows npm Codex Node entry", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const root = home();
    const bin = resolve(root, "node_modules/.bin");
    const entry = resolve(root, "node_modules/@openai/codex/bin/codex.js");
    mkdirSync(bin, { recursive: true });
    mkdirSync(resolve(entry, ".."), { recursive: true });
    writeFileSync(resolve(bin, "codex.cmd"), "@echo off\r\n", { mode: 0o755 });
    writeFileSync(entry, "", { mode: 0o755 });
    expect(resolveCodexExecutablePath({ PATH: bin })).toBe(entry);
  });

  it("uses Windows PATH order and rejects unrecognized shell launchers", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const first = home();
    const second = home();
    const entry = resolve(first, "node_modules/@openai/codex/bin/codex.js");
    mkdirSync(resolve(entry, ".."), { recursive: true });
    writeFileSync(resolve(first, "codex.cmd"), "", { mode: 0o755 });
    writeFileSync(entry, "", { mode: 0o755 });
    writeFileSync(resolve(second, "codex.exe"), "", { mode: 0o755 });
    expect(resolveCodexExecutablePath({ PATH: `${first};${second}` })).toBe(
      entry
    );
    const other = resolve(first, "other.cmd");
    writeFileSync(other, "", { mode: 0o755 });
    expect(() =>
      resolveCodexExecutablePath({ MEMORY_CODEX_APP_SERVER_BINARY: other })
    ).toThrow("Unsupported Codex shell launcher");
  });

  const chatgptLauncher =
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
  const executableDependencies = (
    candidates: Record<string, "executable" | "not-executable">
  ) =>
    ({
      existsSync: (candidate: string) => candidate in candidates,
      statSync: (candidate: string) => ({
        isFile: () => candidate in candidates
      }),
      accessSync: (candidate: string) => {
        if (candidates[candidate] === "not-executable") {
          throw new Error("permission denied");
        }
      }
    }) as never;

  describe.skipIf(process.platform === "win32")(
    "macOS executable discovery",
    () => {
      it("finds Codex in the Homebrew directory with a Finder-style PATH", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        expect(
          resolveCodexExecutablePath(
            { PATH: "/usr/bin:/bin", HOME: "/Users/operator" },
            executableDependencies({
              "/opt/homebrew/bin/codex": "executable",
              [chatgptLauncher]: "executable"
            })
          )
        ).toBe("/opt/homebrew/bin/codex");
      });

      it.each([
        chatgptLauncher,
        `/Users/operator${chatgptLauncher}`,
        "/Applications/ChatGPT.app/Contents/Resources/codex"
      ])(
        "finds the bundled Codex launcher at %s without a CLI install",
        (launcher) => {
          vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
          expect(
            resolveCodexExecutablePath(
              { PATH: "/usr/bin:/bin", HOME: "/Users/operator" },
              executableDependencies({ [launcher]: "executable" })
            )
          ).toBe(launcher);
        }
      );

      it("does not identify a ChatGPT app with no Codex launcher as Codex", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        expect(() =>
          resolveCodexExecutablePath(
            { PATH: "/usr/bin:/bin", HOME: "/Users/operator" },
            executableDependencies({
              "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT": "executable"
            })
          )
        ).toThrow("AI Client executable was not found: codex");
      });

      it("finds Codex through the fnm default alias with a Finder-style PATH", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        expect(
          resolveCodexExecutablePath(
            { PATH: "/usr/bin:/bin", HOME: "/Users/operator" },
            executableDependencies({
              "/Users/operator/.local/share/fnm/aliases/default/bin/codex":
                "executable"
            })
          )
        ).toBe("/Users/operator/.local/share/fnm/aliases/default/bin/codex");
      });

      it("prioritizes the explicit Codex binary override", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        const explicit = "/Applications/Codex/bin/codex";
        expect(
          resolveCodexExecutablePath(
            {
              PATH: "/custom/bin",
              MEMORY_CODEX_APP_SERVER_BINARY: `  ${explicit}  `
            },
            executableDependencies({
              [explicit]: "executable",
              "/custom/bin/codex": "executable",
              "/opt/homebrew/bin/codex": "executable"
            })
          )
        ).toBe(explicit);
      });

      it("prioritizes Codex on PATH over macOS fallback directories", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        expect(
          resolveCodexExecutablePath(
            { PATH: "/custom/bin", HOME: "/Users/operator" },
            executableDependencies({
              "/custom/bin/codex": "executable",
              "/Users/operator/.local/bin/codex": "executable",
              "/opt/homebrew/bin/codex": "executable"
            })
          )
        ).toBe("/custom/bin/codex");
      });

      it("reports the existing not-found error when Codex is missing", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        expect(() =>
          resolveCodexExecutablePath(
            { PATH: "/usr/bin:/bin", HOME: "/Users/operator" },
            executableDependencies({})
          )
        ).toThrow("AI Client executable was not found: codex");
      });

      it("reports the existing permission error for non-executable Codex", () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        expect(() =>
          resolveCodexExecutablePath(
            { PATH: "/custom/bin", HOME: "/Users/operator" },
            executableDependencies({
              "/custom/bin/codex": "not-executable"
            })
          )
        ).toThrow("AI Client executable is not executable: codex");
      });
    }
  );

  it("registers resolved PATH executable and preserves existing entries", () => {
    const koedHome = home();
    const registry = resolve(koedHome, "config/ai-client-instances.json");
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(
      registry,
      JSON.stringify({
        version: 1,
        instances: [
          {
            instanceId: "other.default",
            driverId: "other",
            displayName: "Other",
            executablePath: "/bin/other"
          }
        ]
      })
    );

    expect(
      registerExplicitAiClient({
        environment: { KOED_HOME: koedHome, PATH: dirname(process.execPath) },
        driverId: "codex",
        executablePath: basename(process.execPath),
        displayName: "Codex"
      })
    ).toBe(true);
    const result = JSON.parse(readFileSync(registry, "utf8")) as {
      instances: Array<{ instanceId: string; executablePath: string }>;
    };
    expect(result.instances).toHaveLength(2);
    expect(
      result.instances.find(
        (entry: { instanceId: string }) => entry.instanceId === "codex.default"
      )
    ).toMatchObject({
      executablePath: process.execPath
    });
  });

  it("does not replace a default registration owned by another driver", () => {
    const registry = resolve(home(), "instances.json");
    const previous = JSON.stringify({
      version: 1,
      instances: [
        {
          instanceId: "codex.default",
          driverId: "pi",
          displayName: "Pi",
          executablePath: process.execPath
        }
      ]
    });
    writeFileSync(registry, previous);

    expect(() =>
      registerExplicitAiClient({
        environment: { KOED_AI_CLIENT_INSTANCE_REGISTRY: registry },
        driverId: "codex",
        executablePath: process.execPath,
        displayName: "Codex"
      })
    ).toThrow("AI Client instance codex.default belongs to another driver.");
    expect(readFileSync(registry, "utf8")).toBe(previous);
  });

  it("preserves an explicitly disabled registration when refreshing it", () => {
    const registry = resolve(home(), "instances.json");
    writeFileSync(
      registry,
      JSON.stringify({
        version: 1,
        instances: [
          {
            instanceId: "codex.default",
            driverId: "codex",
            displayName: "Codex",
            executablePath: process.execPath,
            enabled: false
          }
        ]
      })
    );

    expect(
      registerExplicitAiClient({
        environment: { KOED_AI_CLIENT_INSTANCE_REGISTRY: registry },
        driverId: "codex",
        executablePath: process.execPath,
        displayName: "Codex"
      })
    ).toBe(true);
    expect(JSON.parse(readFileSync(registry, "utf8"))).toMatchObject({
      instances: [{ instanceId: "codex.default", enabled: false }]
    });
  });

  it("validates absolute and PATH executable candidates identically", () => {
    const koedHome = home();
    const bin = resolve(koedHome, "bin");
    const executable = resolve(bin, "client");
    const nonExecutable = resolve(bin, "not-executable");
    mkdirSync(bin, { recursive: true });
    writeFileSync(executable, "#!/bin/sh\n");
    writeFileSync(nonExecutable, "not executable\n");
    chmodSync(executable, 0o755);
    chmodSync(nonExecutable, 0o644);
    expect(resolveExecutablePath(executable, { PATH: "" })).toBe(executable);
    expect(resolveExecutablePath("client", { PATH: bin })).toBe(executable);
    if (process.platform !== "win32") {
      expect(() => resolveExecutablePath(nonExecutable, { PATH: "" })).toThrow(
        /not executable/
      );
      expect(() =>
        resolveExecutablePath("not-executable", { PATH: bin })
      ).toThrow(/not executable/);
    }
  });

  it("does not register unrelated detected Codex without Koed marker", () => {
    const koedHome = home();
    const codexHome = resolve(koedHome, "codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(resolve(codexHome, "config.toml"), "[mcp_servers.other]\n");

    expect(
      migrateKoedOwnedCodexRegistration({
        environment: {
          KOED_HOME: koedHome,
          CODEX_HOME: codexHome,
          MEMORY_CODEX_APP_SERVER_BINARY: process.execPath,
          PATH: dirname(process.execPath)
        }
      })
    ).toBe(false);
    expect(() =>
      readFileSync(resolve(koedHome, "config/ai-client-instances.json"), "utf8")
    ).toThrow();
  });

  it("migrates Koed-owned Codex configuration under USERPROFILE", () => {
    const koedHome = home();
    const codexHome = resolve(koedHome, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      resolve(codexHome, "config.toml"),
      "# >>> koed\n# <<< koed\n"
    );
    expect(
      migrateKoedOwnedCodexRegistration({
        environment: {
          KOED_HOME: koedHome,
          USERPROFILE: koedHome,
          MEMORY_CODEX_APP_SERVER_BINARY: process.execPath,
          PATH: dirname(process.execPath)
        }
      })
    ).toBe(true);
    expect(
      readFileSync(resolve(koedHome, "config/ai-client-instances.json"), "utf8")
    ).toContain("codex.default");
  });

  it("adds Codex to mixed registry without changing profile bytes", () => {
    const koedHome = home();
    const codexHome = resolve(koedHome, "codex");
    const registryPath = resolve(koedHome, "config/ai-client-instances.json");
    const profile = '# >>> koed\n# <<< koed\nprofile = "operator"\n';
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      registryPath,
      `${JSON.stringify({
        version: 1,
        instances: [
          {
            instanceId: "claude.default",
            driverId: "claude",
            displayName: "Claude Code",
            executablePath: process.execPath,
            configHome: "/tmp/claude"
          }
        ]
      })}\n`
    );
    writeFileSync(resolve(codexHome, "config.toml"), profile);

    expect(
      migrateKoedOwnedCodexRegistration({
        environment: {
          KOED_HOME: koedHome,
          CODEX_HOME: codexHome,
          MEMORY_CODEX_APP_SERVER_BINARY: process.execPath,
          PATH: dirname(process.execPath)
        }
      })
    ).toBe(true);
    expect(readFileSync(resolve(codexHome, "config.toml"), "utf8")).toBe(
      profile
    );
    expect(JSON.parse(readFileSync(registryPath, "utf8"))).toEqual({
      version: 1,
      instances: [
        {
          instanceId: "claude.default",
          driverId: "claude",
          displayName: "Claude Code",
          executablePath: process.execPath,
          configHome: "/tmp/claude"
        },
        {
          instanceId: "codex.default",
          driverId: "codex",
          displayName: "Codex",
          executablePath: process.execPath,
          configHome: codexHome
        }
      ]
    });
    expect(
      migrateKoedOwnedCodexRegistration({
        environment: {
          KOED_HOME: koedHome,
          CODEX_HOME: codexHome,
          MEMORY_CODEX_APP_SERVER_BINARY: process.execPath,
          PATH: dirname(process.execPath)
        }
      })
    ).toBe(false);
  });

  it("reports malformed legacy registry without blocking migration caller", () => {
    const koedHome = home();
    const codexHome = resolve(koedHome, "codex");
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(resolve(koedHome, "config/ai-client-instances.json"), "{");
    writeFileSync(
      resolve(codexHome, "config.toml"),
      "# >>> koed\n# <<< koed\n"
    );

    const result = migrateKoedOwnedCodexRegistrationBestEffort({
      environment: {
        KOED_HOME: koedHome,
        CODEX_HOME: codexHome,
        MEMORY_CODEX_APP_SERVER_BINARY: process.execPath,
        PATH: dirname(process.execPath)
      }
    });

    expect(result.migrated).toBe(false);
    expect(result.diagnostic).toContain(
      "AI Client instance registry is malformed"
    );
  });

  it("refuses to overwrite malformed registry", () => {
    const koedHome = home();
    const registry = resolve(koedHome, "config/ai-client-instances.json");
    mkdirSync(resolve(koedHome, "config"), { recursive: true });
    writeFileSync(registry, "{");
    expect(() =>
      registerExplicitAiClient({
        environment: { KOED_HOME: koedHome, PATH: dirname(process.execPath) },
        driverId: "codex",
        executablePath: basename(process.execPath),
        displayName: "Codex"
      })
    ).toThrow(/malformed/);
    expect(readFileSync(registry, "utf8")).toBe("{");
  });
});
