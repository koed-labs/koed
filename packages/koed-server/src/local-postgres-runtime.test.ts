import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectLocalPostgresRuntimeStatus,
  localPostgresEnv,
  resolveBundledPostgresMode,
  resolveLocalPostgresRuntimePaths,
  startLocalPostgresRuntime
} from "./local-postgres-runtime.js";
import type { KoedServerPaths } from "./paths.js";

const temps: string[] = [];
const executable = (name: string) =>
  process.platform === "win32" ? name + ".exe" : name;
const tempDir = () => {
  const path = mkdtempSync(resolve(tmpdir(), "koed-local-postgres-"));
  temps.push(path);
  return path;
};

const paths = (root: string): KoedServerPaths => ({
  koedHome: root,
  configDir: resolve(root, "config"),
  logsDir: resolve(root, "logs"),
  runDir: resolve(root, "run"),
  dataDir: resolve(root, "data"),
  modelsDir: resolve(root, "models"),
  cacheDir: resolve(root, "cache"),
  componentsDir: resolve(root, "runtime", "components"),
  generationsDir: resolve(root, "runtime", "generations"),
  postgresDataDir: resolve(root, "data", "postgres"),
  postgresRunDir: resolve(root, "run", "postgres"),
  postgresLogPath: resolve(root, "logs", "postgres.log"),
  runtimeStatePath: resolve(root, "run", "koed-server.json"),
  lastVerificationPath: resolve(root, "run", "last-verification.json"),
  serverConfigPath: resolve(root, "config", "server.json"),
  localPortsPath: resolve(root, "config", "local-ports.json"),
  localAppCredentialPath: resolve(root, "config", "local-app-credential.json"),
  upstreamBackendsPath: resolve(root, "config", "upstream-backends.json"),
  projectMetadataPath: resolve(root, "config", "projects.json"),
  projectTeamWorkspaceLinksPath: resolve(
    root,
    "config",
    "project-team-workspaces.json"
  ),
  upstreamEnrollmentsPath: resolve(root, "run", "upstream-enrollments.json"),
  upstreamDisconnectCleanupPath: resolve(
    root,
    "run",
    "upstream-disconnect-cleanup.json"
  ),
  repoRoot: root
});

const spawnResult = (status = 0, stderr = "") =>
  ({ stdout: "", stderr, status, signal: null, pid: 1, output: [] }) as never;

afterEach(() => {
  for (const path of temps.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("local Postgres runtime", () => {
  it.each([
    ["win32", "ignore"],
    ["linux", ["ignore", "pipe", "pipe"]]
  ] as const)("uses safe startup output handling on %s", (platform, stdio) => {
    const root = tempDir();
    const calls: Array<{
      args: string[];
      stdio: unknown;
    }> = [];
    const result = startLocalPostgresRuntime(
      paths(root),
      {
        KOED_POSTGRES_BIN_DIR: resolve(root, "bin"),
        POSTGRES_PASSWORD: "secret"
      },
      {
        platform,
        existsSync: () => true,
        spawnSync: (_command, args, options) => {
          calls.push({ args, stdio: options?.stdio });
          return spawnResult(args.includes("status") ? 1 : 0);
        }
      }
    );
    expect(result.ok).toBe(true);
    expect(calls.find((call) => call.args.includes("start"))?.stdio).toEqual(
      stdio
    );
    expect(calls.find((call) => call.args.includes("status"))?.stdio).toEqual([
      "ignore",
      "pipe",
      "pipe"
    ]);
  });

  it("provides a log location when Windows startup fails without output", () => {
    const root = tempDir();
    const result = startLocalPostgresRuntime(
      paths(root),
      {
        KOED_POSTGRES_BIN_DIR: resolve(root, "bin"),
        POSTGRES_PASSWORD: "secret"
      },
      {
        platform: "win32",
        existsSync: () => true,
        spawnSync: (_command, args) =>
          spawnResult(args.includes("status") || args.includes("start") ? 1 : 0)
      }
    );
    expect(result.ok).toBe(false);
    expect(result.status.message).toBe(
      "Could not start bundled-local native Postgres."
    );
    expect(result.status.action).toContain(
      resolve(root, "logs", "postgres.log")
    );
  });

  it("discovers Windows packaged executables and preserves explicit overrides", () => {
    const root = tempDir();
    const bin = resolve(root, "koed-runtime", "postgres", "bin");
    mkdirSync(bin, { recursive: true });
    for (const name of ["initdb.exe", "pg_ctl.exe", "psql.exe"]) {
      writeFileSync(resolve(bin, name), "");
    }
    const runtime = resolveLocalPostgresRuntimePaths(
      paths(root),
      { KOED_PACKAGED_DESKTOP: "1", KOED_PACKAGED_RESOURCES_PATH: root },
      existsSync,
      "win32"
    );
    expect(runtime.artifactSource).toBe("packaged-resource");
    expect(runtime.initdbBin).toBe(resolve(bin, "initdb.exe"));
    expect(runtime.pgCtlBin).toBe(resolve(bin, "pg_ctl.exe"));
    expect(runtime.psqlBin).toBe(resolve(bin, "psql.exe"));
    const overridden = resolveLocalPostgresRuntimePaths(
      paths(root),
      {
        KOED_POSTGRES_BIN_DIR: bin,
        KOED_POSTGRES_PSQL_BIN: resolve(root, "custom")
      },
      existsSync,
      "win32"
    );
    expect(overridden.psqlBin).toBe(resolve(root, "custom"));
    expect(overridden.pgCtlBin).toBe(resolve(bin, "pg_ctl.exe"));
  });
  it("never substitutes bundled Postgres after a native selection is admitted", () => {
    const root = tempDir();
    const selected = resolve(root, "runtime/native/selections/verified");
    const runtime = resolveLocalPostgresRuntimePaths(
      { ...paths(root), nativeSelectionRoot: selected },
      { KOED_PACKAGED_DESKTOP: "1", KOED_PACKAGED_RESOURCES_PATH: root },
      (candidate) => !String(candidate).startsWith(selected)
    );
    expect(runtime.pgCtlBin).toBe(
      resolve(selected, "postgres/bin", executable("pg_ctl"))
    );
    expect(runtime.initdbBin).toBe(
      resolve(selected, "postgres/bin", executable("initdb"))
    );
    expect(runtime.artifactSource).toBe("koed-home-runtime");
  });
  it("resolves bundled paths and local DATABASE_URL", () => {
    const root = tempDir();
    const runtime = resolveLocalPostgresRuntimePaths(paths(root), {
      KOED_POSTGRES_BIN_DIR: resolve(root, "bin"),
      POSTGRES_HOST_PORT: "15433",
      POSTGRES_PASSWORD: "secret"
    });

    expect(runtime.pgCtlBin).toBe(resolve(root, "bin", executable("pg_ctl")));
    expect(runtime.dataDir).toBe(resolve(root, "data", "postgres"));
    expect(localPostgresEnv(runtime).DATABASE_URL).toBe(
      "postgres://koed:secret@127.0.0.1:15433/koed"
    );
  });

  it("resolves bundled-local Postgres to native-only mode", () => {
    const root = tempDir();
    expect(resolveBundledPostgresMode(paths(root), {}, () => false)).toBe(
      "native"
    );
    expect(
      resolveBundledPostgresMode(
        paths(root),
        { KOED_BUNDLED_POSTGRES_MODE: "compose" },
        () => false
      )
    ).toBe("native");
  });

  it("prefers packaged Postgres resources over source checkout in packaged mode", () => {
    const root = tempDir();
    mkdirSync(resolve(root, "koed-runtime", "postgres", "bin"), {
      recursive: true
    });
    mkdirSync(resolve(root, "vendor", "postgres", "bin"), {
      recursive: true
    });
    for (const entry of ["initdb", "pg_ctl", "psql"].map(executable)) {
      writeFileSync(
        resolve(root, "koed-runtime", "postgres", "bin", entry),
        ""
      );
      writeFileSync(resolve(root, "vendor", "postgres", "bin", entry), "");
    }

    const runtime = resolveLocalPostgresRuntimePaths(paths(root), {
      KOED_PACKAGED_DESKTOP: "1",
      KOED_PACKAGED_RESOURCES_PATH: root
    });

    expect(runtime.artifactSource).toBe("packaged-resource");
    expect(runtime.pgCtlBin).toBe(
      resolve(root, "koed-runtime", "postgres", "bin", executable("pg_ctl"))
    );
  });

  it("rejects source checkout Postgres fallback in packaged mode", () => {
    const root = tempDir();
    mkdirSync(resolve(root, "vendor", "postgres", "bin"), {
      recursive: true
    });
    for (const entry of ["initdb", "pg_ctl", "psql"].map(executable)) {
      writeFileSync(resolve(root, "vendor", "postgres", "bin", entry), "");
    }

    const runtime = resolveLocalPostgresRuntimePaths(paths(root), {
      KOED_PACKAGED_DESKTOP: "1",
      KOED_PACKAGED_RESOURCES_PATH: root
    });

    expect(runtime.artifactSource).toBe("koed-home-runtime");
    expect(runtime.pgCtlBin).toBe(
      resolve(root, "runtime", "postgres", "bin", executable("pg_ctl"))
    );
  });

  it("reports missing native binaries with an actionable status", () => {
    const root = tempDir();
    const status = collectLocalPostgresRuntimeStatus(
      paths(root),
      { KOED_POSTGRES_BIN_DIR: resolve(root, "bin") },
      { existsSync: () => false }
    );

    expect(status.state).toBe("not_configured");
    expect(status.message).toContain("initdb");
    expect(status.action).toContain("WSL");
    expect(status.action).toContain("KOED_POSTGRES_BIN_DIR");
  });

  it.skipIf(process.platform === "win32")(
    "initializes, starts, creates database, and enables pgvector",
    () => {
      const root = tempDir();
      const bin = resolve(root, "bin");
      mkdirSync(bin, { recursive: true });
      const commands: Array<{
        command: string;
        args: string[];
        env: NodeJS.ProcessEnv;
      }> = [];

      const result = startLocalPostgresRuntime(
        paths(root),
        {
          KOED_POSTGRES_BIN_DIR: bin,
          POSTGRES_PASSWORD: "secret",
          Postgres_Password: "stale",
          Database_Url: "stale",
          Koed_Bundled_Postgres_Password: "stale",
          PGSERVICE: "untrusted",
          PGOPTIONS: "untrusted",
          PGPASSFILE: "untrusted"
        },
        {
          existsSync: (filePath) => !String(filePath).endsWith("PG_VERSION"),
          spawnSync: (command, args, options) => {
            commands.push({ command, args, env: options?.env ?? {} });
            if (command.endsWith("pg_ctl") && args.includes("status")) {
              return spawnResult(1, "not running");
            }
            return spawnResult();
          }
        }
      );

      expect(result.ok).toBe(true);
      expect(result.env.DATABASE_URL).toBe(
        "postgres://koed:secret@127.0.0.1:15432/koed"
      );
      expect(result.env).toMatchObject({ LANG: "C", LC_ALL: "C" });
      const initArgs = commands.find(
        (entry) => entry.command.endsWith("initdb") && entry.args.includes("-D")
      )?.args;
      expect(initArgs).toContain("--encoding=UTF8");
      expect(initArgs).toContain("--auth-local=scram-sha-256");
      expect(initArgs).toContain("--auth-host=scram-sha-256");
      expect(commands.every((entry) => !entry.args.includes("secret"))).toBe(
        true
      );
      for (const command of commands) {
        expect(command.env.PGSERVICE).toBeUndefined();
        expect(command.env.Postgres_Password).toBeUndefined();
        expect(command.env.Database_Url).toBeUndefined();
        expect(command.env.Koed_Bundled_Postgres_Password).toBeUndefined();
        expect(command.env.PGOPTIONS).toBeUndefined();
        expect(command.env.PGPASSFILE).toBeUndefined();
        expect(command.env.PGPASSWORD).toBe(
          command.command.endsWith("psql") ? "secret" : undefined
        );
        if (command.command.endsWith("psql")) {
          expect(command.args).toContain("-X");
          expect(command.args).toContain("-w");
        }
      }
      expect(commands.map((entry) => entry.command)).toEqual([
        resolve(bin, "initdb"),
        resolve(bin, "initdb"),
        resolve(bin, "pg_ctl"),
        resolve(bin, "pg_ctl"),
        resolve(bin, "psql"),
        resolve(bin, "psql"),
        resolve(bin, "psql")
      ]);
      const startArgs = commands.find(
        (entry) =>
          entry.command.endsWith("pg_ctl") && entry.args.includes("start")
      )?.args;
      expect(startArgs?.join(" ")).toContain("-h 127.0.0.1 -p 15432");
      expect(startArgs?.join(" ")).not.toContain(" -k ");
      expect(existsSync(resolve(root, "logs"))).toBe(true);
      expect(commands.at(-2)?.args.join(" ")).toContain("CREATE DATABASE");
      expect(commands.at(-1)?.args.join(" ")).toContain(
        "CREATE EXTENSION IF NOT EXISTS vector"
      );
      expect(result.status.paths).not.toHaveProperty("password");
    }
  );

  it("does not initialize without a credential or on Windows without ACL verification", () => {
    const root = tempDir();
    for (const [platform, password] of [
      ["linux", undefined],
      ["win32", "secret"]
    ] as const) {
      const calls: string[][] = [];
      const result = startLocalPostgresRuntime(
        paths(root),
        {
          KOED_POSTGRES_BIN_DIR: resolve(root, "bin"),
          POSTGRES_PASSWORD: password
        },
        {
          platform,
          existsSync: (path) => !String(path).endsWith("PG_VERSION"),
          spawnSync: (_command, args) => {
            calls.push(args);
            return spawnResult();
          }
        }
      );
      expect(result.ok).toBe(false);
      expect(result.status.state).toBe("needs_attention");
      expect(calls).toEqual([]);
      expect(existsSync(resolve(root, "data", "postgres"))).toBe(false);
    }
  });

  it("leaves an existing cluster untouched when its credential is unavailable", () => {
    const root = tempDir();
    const dataDir = resolve(root, "data", "postgres");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(resolve(dataDir, "PG_VERSION"), "17\n");
    let calls = 0;
    const result = startLocalPostgresRuntime(
      paths(root),
      { KOED_POSTGRES_BIN_DIR: resolve(root, "bin") },
      {
        existsSync: () => true,
        spawnSync: () => {
          calls += 1;
          return spawnResult();
        }
      }
    );
    expect(result.ok).toBe(false);
    expect(result.status.action).toContain(
      "Restore the existing local Postgres credential"
    );
    expect(calls).toBe(0);
    expect(readFileSync(resolve(dataDir, "PG_VERSION"), "utf8")).toBe("17\n");
  });

  it("does not initialize a nonempty data directory without PG_VERSION", () => {
    const root = tempDir();
    const dataDir = resolve(root, "data", "postgres");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(resolve(dataDir, "partial-data"), "preserve");
    let calls = 0;
    const result = startLocalPostgresRuntime(
      paths(root),
      {
        KOED_POSTGRES_BIN_DIR: resolve(root, "bin"),
        POSTGRES_PASSWORD: "existing"
      },
      {
        existsSync: (path) => !String(path).endsWith("PG_VERSION"),
        spawnSync: () => {
          calls += 1;
          return spawnResult();
        }
      }
    );
    expect(result.ok).toBe(false);
    expect(result.status.message).toContain("not empty");
    expect(calls).toBe(0);
    expect(readFileSync(resolve(dataDir, "partial-data"), "utf8")).toBe(
      "preserve"
    );
  });

  it.skipIf(process.platform === "win32")(
    "removes the private password file when initdb throws",
    () => {
      const root = tempDir();
      expect(() =>
        startLocalPostgresRuntime(
          paths(root),
          {
            KOED_POSTGRES_BIN_DIR: resolve(root, "bin"),
            POSTGRES_PASSWORD: "secret"
          },
          {
            platform: "linux",
            existsSync: (path) => !String(path).endsWith("PG_VERSION"),
            spawnSync: (_command, args) => {
              if (args.includes("--pwfile")) {
                const file = args[args.indexOf("--pwfile") + 1]!;
                expect(readFileSync(file, "utf8")).toBe("secret\n");
                expect(statSync(file).mode & 0o777).toBe(0o600);
                throw new Error("synthetic initdb failure");
              }
              return spawnResult();
            }
          }
        )
      ).toThrow("synthetic initdb failure");
      expect(readdirSync(resolve(root, "run", "postgres"))).toEqual([]);
    }
  );

  it("reports running status when pg_ctl status succeeds", () => {
    const root = tempDir();
    const bin = resolve(root, "bin");
    mkdirSync(resolve(root, "data", "postgres"), { recursive: true });
    writeFileSync(resolve(root, "data", "postgres", "PG_VERSION"), "16");
    const status = collectLocalPostgresRuntimeStatus(
      paths(root),
      { KOED_POSTGRES_BIN_DIR: bin },
      { existsSync: () => true, spawnSync: () => spawnResult() }
    );

    expect(status.state).toBe("healthy");
    expect(status.runtime).toBe("native-postgres");
    expect(status.paths).not.toHaveProperty("password");
  });
});
