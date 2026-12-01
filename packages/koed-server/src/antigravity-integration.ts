import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { resolveExecutablePath } from "./ai-client-registry.js";
import {
  resolveKoedAppRuntime,
  resolveKoedAppRuntimeExecution
} from "./app-runtime.js";
import type { DesktopRuntimeCapability } from "./desktop-runtime-capability.js";
import { resolveKoedServerPaths } from "./paths.js";
import { resolveVerifiedPackagedRuntime } from "./service-runtime-selection.js";

const integrationKey = "koed";
const recordSchema = z.record(z.string(), z.unknown());
const absolutePath = z
  .string()
  .max(4096)
  .refine((value) => path.isAbsolute(value) && !/[\0\r\n]/.test(value));
const registrationSchema = z
  .object({
    version: z.literal(1),
    koedHome: absolutePath,
    home: absolutePath,
    executablePath: absolutePath,
    clientVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    node: absolutePath,
    electronAsNode: z.boolean(),
    mcp: absolutePath,
    hook: absolutePath
  })
  .strict();
type Registration = z.infer<typeof registrationSchema>;
type ObjectRecord = Record<string, unknown>;
type FileSnapshot = { file: string; text: string | null; value: ObjectRecord };
const readSnapshot = (file: string): FileSnapshot => {
  try {
    const state = lstatSync(file);
    if (!state.isFile() || state.size > 4 * 1024 * 1024)
      throw new Error(
        "Antigravity integration file must be a bounded regular file."
      );
    const text = readFileSync(file, "utf8");
    return { file, text, value: recordSchema.parse(JSON.parse(text)) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { file, text: null, value: {} };
    throw error;
  }
};

const save = (file: string, text: string | null) => {
  if (text === null) {
    rmSync(file);
    return;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
};
const commit = (
  changes: Array<{ before: FileSnapshot; value: ObjectRecord | null }>
) => {
  const written: Array<{ before: FileSnapshot; text: string | null }> = [];
  try {
    for (const { before, value } of changes) {
      if (
        value === null
          ? before.text === null
          : isDeepStrictEqual(before.value, value)
      )
        continue;
      if (readSnapshot(before.file).text !== before.text)
        throw new Error(
          "Antigravity configuration changed during setup. Retry the operation."
        );
      const text =
        value === null ? null : `${JSON.stringify(value, null, 2)}\n`;
      save(before.file, text);
      written.push({ before, text });
    }
  } catch (error) {
    for (const { before, text } of written.reverse()) {
      if (readSnapshot(before.file).text === text)
        save(before.file, before.text);
    }
    throw error;
  }
};

const registrationPath = (koedHome: string) =>
  path.join(koedHome, "config", "antigravity-cli.json");
const registrationFrom = (
  snapshot: FileSnapshot,
  koedHome: string
): Registration | null => {
  if (snapshot.text === null) return null;
  const registration = registrationSchema.parse(snapshot.value);
  if (registration.koedHome !== koedHome)
    throw new Error(
      "Antigravity registration belongs to a different KOED_HOME."
    );
  return registration;
};

export const readAntigravityCaptureRegistration = (koedHome: string) =>
  registrationFrom(readSnapshot(registrationPath(koedHome)), koedHome);

const profileDirectory = (home: string, create = false) => {
  const root = realpathSync(home);
  const gemini = path.join(root, ".gemini");
  const config = path.join(gemini, "config");
  for (const directory of [gemini, config]) {
    if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      if (!lstatSync(directory).isDirectory())
        throw new Error(
          "Antigravity configuration directory must not be a symlink."
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return config;
};

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const nativeEntries = (registration: Registration) => {
  const { node, hook, koedHome, mcp, electronAsNode } = registration;
  const command = `${electronAsNode ? "ELECTRON_RUN_AS_NODE=1 " : ""}${[node, hook, "--source=antigravity", "--koed-home", koedHome].map(shellQuote).join(" ")}`;
  const entry = { command, timeout: 2 };
  return {
    hooks: {
      SessionStart: [entry],
      PostToolUse: [{ matcher: ".*", hooks: [entry] }],
      Stop: [entry]
    },
    mcp: {
      command: node,
      args: [mcp],
      disabled: false,
      env: {
        KOED_HOME: koedHome,
        ...(electronAsNode ? { ELECTRON_RUN_AS_NODE: "1" } : {})
      }
    }
  };
};

const mcpServers = (snapshot: FileSnapshot): ObjectRecord =>
  snapshot.value.mcpServers === undefined
    ? {}
    : recordSchema.parse(snapshot.value.mcpServers);

const assertOwnedOrMissing = (
  value: unknown,
  expected: unknown,
  file: string
) => {
  if (
    value !== undefined &&
    (expected === undefined || !isDeepStrictEqual(value, expected))
  )
    throw new Error(
      `Antigravity ${file} contains a Koed entry this installation does not own. It was not overwritten.`
    );
};

/** Refuse to deliver Memory evidence into a profile with third-party hooks,
 * servers or executable customizations. Credentials remain opaque to Koed. */
export const assertAntigravityMemoryProfile = (
  koedHome: string,
  selectedHome: string
) => {
  if (!absolutePath.safeParse(selectedHome).success)
    throw new Error(
      "Antigravity Memory Model home must be an absolute directory."
    );
  const home = realpathSync(selectedHome);
  const profile = profileDirectory(home);
  const gemini = path.join(home, ".gemini");
  const legacy = path.join(gemini, "antigravity-cli");
  const registration = readAntigravityCaptureRegistration(koedHome);
  const owned =
    registration?.home === home ? nativeEntries(registration) : undefined;
  const requireOwned = (entries: ObjectRecord, expected: unknown) => {
    for (const [key, entry] of Object.entries(entries)) {
      if (
        key !== integrationKey ||
        !expected ||
        !isDeepStrictEqual(entry, expected)
      ) {
        throw new Error(
          "Antigravity Memory Models require a clean signed-in profile without third-party hooks or MCP servers."
        );
      }
    }
  };
  requireOwned(
    readSnapshot(path.join(profile, "hooks.json")).value,
    owned?.hooks
  );
  requireOwned(
    mcpServers(readSnapshot(path.join(profile, "mcp_config.json"))),
    owned?.mcp
  );

  const names = [
    "AGENTS.md",
    "GEMINI.md",
    "rules",
    "rules.json",
    "skills",
    "skills.json",
    "agents",
    "agents.json",
    "plugins",
    "plugins.json",
    "workflows",
    "workflows.json"
  ];
  for (const directory of [gemini, profile, legacy]) {
    try {
      if (!lstatSync(directory).isDirectory())
        throw new Error(
          "Antigravity Memory Model customization directories must not be symlinks."
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      const target = path.join(directory, name);
      try {
        if (lstatSync(target).isDirectory() && readdirSync(target).length === 0)
          continue;
        throw new Error(
          "Antigravity Memory Models require a clean signed-in profile without user rules, skills, agents or plugins."
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return home;
};

type AntigravityIntegrationResult = {
  ok: boolean;
  koedHome: string;
  clientVersion?: string;
  error?: string;
};

export const checkAntigravityIntegration = (
  koedHome: string
): AntigravityIntegrationResult => {
  const registration = readAntigravityCaptureRegistration(koedHome);
  if (!registration)
    return {
      ok: false,
      koedHome,
      error: "Antigravity CLI is not configured for this Koed home."
    };
  const profile = profileDirectory(registration.home);
  const entries = nativeEntries(registration);
  const ok =
    isDeepStrictEqual(
      readSnapshot(path.join(profile, "hooks.json")).value[integrationKey],
      entries.hooks
    ) &&
    isDeepStrictEqual(
      mcpServers(readSnapshot(path.join(profile, "mcp_config.json")))[
        integrationKey
      ],
      entries.mcp
    ) &&
    [
      registration.executablePath,
      registration.node,
      registration.mcp,
      registration.hook
    ].every((file) => {
      try {
        return lstatSync(realpathSync(file)).isFile();
      } catch {
        return false;
      }
    });
  return {
    ok,
    koedHome,
    clientVersion: registration.clientVersion,
    ...(ok
      ? {}
      : {
          error:
            "Antigravity CLI setup is incomplete. Check the client profile and repair the integration."
        })
  };
};

const antigravityExecutable = (environment: NodeJS.ProcessEnv) => {
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new Error(
      "Antigravity CLI integration supports macOS and native Linux/WSL only."
    );
  const home = realpathSync(environment.HOME ?? homedir());
  const search = {
    ...environment,
    PATH:
      environment.PATH?.split(path.delimiter)
        .filter(path.isAbsolute)
        .join(path.delimiter) ?? ""
  };
  const configured = environment.KOED_ANTIGRAVITY_EXECUTABLE?.trim();
  if (configured && !path.isAbsolute(configured))
    throw new Error("KOED_ANTIGRAVITY_EXECUTABLE must be an absolute path.");
  const executablePath = resolveExecutablePath(
    configured ?? "agy",
    search,
    {},
    [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
  );
  return { home, search, executablePath };
};

export const detectAntigravityCli = (
  environment: NodeJS.ProcessEnv
): boolean => {
  try {
    antigravityExecutable(environment);
    return true;
  } catch {
    return false;
  }
};

export const setupAntigravity = async (
  environment: NodeJS.ProcessEnv = process.env,
  desktopRuntimeCapability?: DesktopRuntimeCapability
) => {
  const paths = resolveKoedServerPaths(environment);
  const { home, search, executablePath } = antigravityExecutable(environment);
  const version = spawnSync(executablePath, ["--version"], {
    cwd: home,
    timeout: 4000,
    maxBuffer: 32_768,
    encoding: "utf8",
    env: { HOME: home, PATH: search.PATH, LANG: environment.LANG },
    stdio: ["ignore", "pipe", "ignore"]
  });
  const clientVersion = version.stdout?.match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
  if (version.status !== 0 || !clientVersion)
    throw new Error("Could not verify the Antigravity CLI version.");
  const [major, minor, patch] = clientVersion.split(".").map(Number);
  if (
    major! < 1 ||
    (major === 1 && (minor! < 5 || (minor === 5 && patch! < 21)))
  )
    throw new Error("Antigravity CLI 1.5.21 or newer is required.");
  const runtime =
    resolveKoedAppRuntimeExecution() === "packaged"
      ? await resolveVerifiedPackagedRuntime(
          paths,
          environment,
          {
            components: ["base"],
            processes: ["local-ai-runtime"],
            queue: "bullmq",
            native: [],
            models: []
          },
          undefined,
          desktopRuntimeCapability
        )
      : resolveKoedAppRuntime(paths, environment);
  if (
    ![runtime.mcpCli, runtime.captureHook].every((file) =>
      lstatSync(file).isFile()
    )
  )
    throw new Error("Build the Koed MCP Server and Capture Hook before setup.");
  const node = resolveExecutablePath(
    environment.MEMORY_NODE_COMMAND?.trim() || process.execPath,
    search
  );
  const registration = registrationSchema.parse({
    version: 1,
    koedHome: paths.koedHome,
    home,
    executablePath,
    clientVersion,
    node,
    electronAsNode:
      node === process.execPath && Boolean(process.versions.electron),
    mcp: runtime.mcpCli,
    hook: runtime.captureHook
  });
  const profile = profileDirectory(home, true);
  const unlock = lockfile.lockSync(path.join(profile, "mcp_config.json"), {
    realpath: false
  });
  try {
    const stored = readSnapshot(registrationPath(paths.koedHome));
    const previous = registrationFrom(stored, paths.koedHome);
    if (previous && previous.home !== home)
      throw new Error(
        "Remove the existing Antigravity CLI registration before changing profiles."
      );
    const old = previous ? nativeEntries(previous) : null;
    const expected = nativeEntries(registration);
    const hooks = readSnapshot(path.join(profile, "hooks.json"));
    const mcp = readSnapshot(path.join(profile, "mcp_config.json"));
    const servers = mcpServers(mcp);
    assertOwnedOrMissing(hooks.value[integrationKey], old?.hooks, "hooks.json");
    assertOwnedOrMissing(servers[integrationKey], old?.mcp, "mcp_config.json");
    mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
    commit([
      {
        before: hooks,
        value: { ...hooks.value, [integrationKey]: expected.hooks }
      },
      {
        before: mcp,
        value: {
          ...mcp.value,
          mcpServers: { ...servers, [integrationKey]: expected.mcp }
        }
      },
      { before: stored, value: registration }
    ]);
  } finally {
    unlock();
  }
  return checkAntigravityIntegration(paths.koedHome);
};

export const removeAntigravity = (koedHome: string) => {
  const stored = readSnapshot(registrationPath(koedHome));
  const registration = registrationFrom(stored, koedHome);
  if (!registration) return { ok: true, koedHome };
  const profile = profileDirectory(registration.home, true);
  const unlock = lockfile.lockSync(path.join(profile, "mcp_config.json"), {
    realpath: false
  });
  try {
    const old = nativeEntries(registration);
    const hooks = readSnapshot(path.join(profile, "hooks.json"));
    const mcp = readSnapshot(path.join(profile, "mcp_config.json"));
    const servers = { ...mcpServers(mcp) };
    assertOwnedOrMissing(hooks.value[integrationKey], old.hooks, "hooks.json");
    assertOwnedOrMissing(servers[integrationKey], old.mcp, "mcp_config.json");
    const newHooks = { ...hooks.value };
    delete newHooks[integrationKey];
    delete servers[integrationKey];
    commit([
      { before: hooks, value: newHooks },
      ...(mcp.text === null
        ? []
        : [{ before: mcp, value: { ...mcp.value, mcpServers: servers } }]),
      { before: stored, value: null }
    ]);
  } finally {
    unlock();
  }
  return { ok: true, koedHome };
};
