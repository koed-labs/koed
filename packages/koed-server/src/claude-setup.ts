import type { DesktopRuntimeCapability } from "./desktop-runtime-capability.js";
import {
  spawnSync as nodeSpawnSync,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns
} from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  nodeCliInvocation,
  nodeCliProcessEnvironment
} from "@koed-labs/shared";
import {
  resolveKoedAppRuntime,
  resolveKoedAppRuntimeExecution
} from "./app-runtime.js";
import { resolveVerifiedPackagedRuntime } from "./service-runtime-selection.js";
import { windowsHookCommand } from "./codex-config-block.mjs";
import {
  supportsWindowsClientSetup,
  windowsClientConfig
} from "./windows-client-integration.js";
import { resolveKoedServerPaths } from "./paths.js";
import {
  assertAiClientRegistryWritable,
  captureAiClientRegistry,
  type ExecutablePathDependencies,
  ExecutableNotFoundError,
  registerExplicitAiClient,
  removeExplicitAiClient,
  restoreAiClientRegistry,
  resolveExecutablePath,
  resolveExecutablePathWithPlatformFallbacks
} from "./ai-client-registry.js";

import {
  captureClaudeBackgroundJournal,
  configureClaudeBackgroundRecall,
  removeClaudeBackgroundRecall,
  writeClaudeBackgroundJournal,
  writeClaudeSettingsFileAtomic,
  type ClaudeBackgroundJournalSnapshot,
  type ClaudeBackgroundRecallStatus
} from "./claude-background-settings.mjs";

import {
  parseClaudeOwnedMcpEntry,
  type ClaudeMcpEntry
} from "./claude-mcp-entry.mjs";

const writeClaudeSettings = (
  path: string,
  content: string,
  atomic: boolean
): void => {
  if (atomic) writeClaudeSettingsFileAtomic(path, content);
  else {
    writeFileSync(path, content, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
};

export function resolveClaudeSdkExecutablePath(
  candidate: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== "win32" || !/\.(?:cmd|bat|ps1)$/iu.test(candidate))
    return candidate;
  const directory = dirname(candidate);
  const modules =
    basename(directory).toLowerCase() === ".bin"
      ? dirname(directory)
      : join(directory, "node_modules");
  const pkg = join(modules, "@anthropic-ai", "claude-code");
  for (const file of [join(pkg, "bin", "claude.exe"), join(pkg, "cli.js")]) {
    if (statSync(file, { throwIfNoEntry: false })?.isFile())
      return realpathSync(file);
  }
  throw new Error(
    `Claude Code launcher ${candidate} cannot be passed safely to the Agent SDK. Install the native Claude Code executable or use an npm installation with a verifiable package entry.`
  );
}

export const resolveClaudeExecutablePath = (
  environment: NodeJS.ProcessEnv,
  dependencies: ExecutablePathDependencies = {},
  platform: NodeJS.Platform = process.platform
): string => {
  const configured = environment.KOED_CLAUDE_CODE_EXECUTABLE?.trim();
  if (platform !== "win32")
    return resolveExecutablePathWithPlatformFallbacks(
      configured || "claude",
      environment,
      dependencies,
      platform
    );
  if (configured && !isAbsolute(configured))
    throw new Error("KOED_CLAUDE_CODE_EXECUTABLE must be an absolute path.");
  const home = environment.HOME ?? environment.USERPROFILE ?? homedir();
  const path = environment.PATH ?? environment.Path ?? process.env.PATH ?? "";
  // npm also installs a POSIX shell script named "claude" beside claude.cmd.
  // Search Windows launchers in PATH order, never the extensionless script.
  const extensions = (environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) =>
      [".com", ".exe", ".bat", ".cmd", ".ps1"].includes(extension)
    );
  const candidates = configured
    ? [configured]
    : path
        .split(";")
        .filter(isAbsolute)
        .flatMap((dir) =>
          extensions.map((extension) => join(dir, "claude" + extension))
        );
  if (!configured) {
    candidates.push(join(home, ".local", "bin", "claude.exe"));
    if (environment.LOCALAPPDATA)
      candidates.push(
        join(environment.LOCALAPPDATA, "Programs", "Claude Code", "claude.exe")
      );
  }
  for (const candidate of candidates) {
    if (
      !isAbsolute(candidate) ||
      !(dependencies.existsSync ?? existsSync)(candidate)
    )
      continue;
    const file = resolveExecutablePath(candidate, { PATH: "" }, dependencies);
    return resolveClaudeSdkExecutablePath(file, platform);
  }
  throw new ExecutableNotFoundError(
    "Claude Code was not found. Install Claude Code or set KOED_CLAUDE_CODE_EXECUTABLE to its absolute path."
  );
};

export const MINIMUM_CLAUDE_CODE_VERSION = "2.1.227";
export const CLAUDE_HOOK_EVENTS = [
  "PreToolUse",
  "SessionStart",
  "UserPromptSubmit",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "SessionEnd"
] as const;

export interface KoedServerSetupClaudeResult {
  ok: boolean;
  state: "healthy" | "needs_attention";
  command: string;
  koedHome: string;
  checkedAt: string;
  settingsPath: string;
  profileConfigured?: boolean;
  backgroundRecall?: ClaudeBackgroundRecallStatus;
  authenticationState?: "authenticated" | "unauthenticated" | "unknown";
  executionCapabilities?: "ready" | "unavailable";
  stdout?: string;
  stderr?: string;
  error?: string;
  action?: string;
}

type SpawnSyncLike = typeof nodeSpawnSync;

const spawnClaude = (
  spawnSync: SpawnSyncLike,
  executablePath: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding
): SpawnSyncReturns<string> => {
  const invocation = nodeCliInvocation(executablePath, args);
  return spawnSync(invocation.command, invocation.args, {
    ...options,
    env: nodeCliProcessEnvironment(invocation, options.env ?? {}, process.env)
  });
};
type ClaudeSettings = {
  hooks?: Record<string, unknown[]>;
  [key: string]: unknown;
};

export const isSupportedClaudeCodeVersion = (value: string): boolean => {
  const parsed = value
    .trim()
    .match(/(\d+)\.(\d+)\.(\d+)/)
    ?.slice(1)
    .map(Number);
  if (!parsed) return false;
  const [major, minor, patch] = parsed as [number, number, number];
  return (
    major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 227)))
  );
};

export const resolveClaudeSettingsPath = (
  environment: NodeJS.ProcessEnv
): string =>
  resolve(
    environment.CLAUDE_SETTINGS_PATH?.trim() ||
      `${
        environment.CLAUDE_CONFIG_DIR?.trim() ||
        `${environment.HOME?.trim() || homedir()}/.claude`
      }/settings.json`
  );

export function claudeWindowsRegistration(
  koedHome: string,
  mcpName: string,
  selection?: {
    runtime: { mcpCli: string; captureHook: string };
    capability?: DesktopRuntimeCapability | null;
  }
) {
  if (
    process.platform !== "win32" ||
    resolveKoedAppRuntimeExecution() !== "packaged"
  )
    return;
  const config = windowsClientConfig(koedHome, mcpName);
  // Removal can run with services stopped. Setup and status must also match
  // the runtime selected by Desktop.
  if (
    selection &&
    (!supportsWindowsClientSetup(selection.capability) ||
      selection.runtime.mcpCli !== config.mcpCliPath ||
      selection.runtime.captureHook !== config.captureHookPath)
  )
    throw new Error(
      "Claude Code requires the selected Windows Desktop runtime."
    );
  return {
    mcpCli: config.mcpCliPath,
    captureHook: config.captureHookPath,
    command: config.nodeCommand,
    hook:
      windowsHookCommand(config.windowsLauncher, koedHome, mcpName) +
      " --source claude"
  };
}

const isHookGroup = (entry: unknown): entry is { hooks: unknown[] } =>
  typeof entry === "object" &&
  entry !== null &&
  "hooks" in entry &&
  Array.isArray(entry.hooks);

const matchesWindowsHook = (hook: unknown, command: string) =>
  typeof hook === "object" &&
  hook !== null &&
  "type" in hook &&
  hook.type === "command" &&
  "command" in hook &&
  hook.command === command;

export const hasClaudeKoedHook = (
  entries: unknown,
  captureHookPath: string,
  windowsHook?: string
): boolean =>
  (Array.isArray(entries) ? entries : []).some((entry: unknown) =>
    windowsHook
      ? isHookGroup(entry) &&
        entry.hooks.some((hook) => matchesWindowsHook(hook, windowsHook))
      : JSON.stringify(entry).includes(captureHookPath)
  );

const looksLikeKoedClaudeHook = (
  entry: unknown,
  captureHookPath: string
): boolean => {
  const serialized = JSON.stringify(entry);
  return (
    serialized.includes(captureHookPath) ||
    serialized.includes("koed-capture-hook") ||
    (serialized.includes("capture-hook.js") &&
      serialized.includes("--source") &&
      serialized.includes("claude") &&
      serialized.includes("--koed-home"))
  );
};

const withoutKoedHook = (
  entries: unknown,
  captureHookPath: string,
  windowsHook?: string
): unknown[] => {
  if (!Array.isArray(entries)) return [];
  if (!windowsHook)
    return entries.filter(
      (entry) => !looksLikeKoedClaudeHook(entry, captureHookPath)
    );
  return entries.flatMap((entry: unknown) => {
    if (!isHookGroup(entry)) return [entry];
    const hooks = entry.hooks.filter(
      (hook) => !matchesWindowsHook(hook, windowsHook)
    );
    if (hooks.length === entry.hooks.length) return [entry];
    return hooks.length ? [{ ...entry, hooks }] : [];
  });
};

export const claudeAuthenticationState = (
  result: Pick<SpawnSyncReturns<string>, "error" | "status" | "stdout">
): "authenticated" | "unauthenticated" | "unknown" => {
  if (result.error) return "unknown";
  try {
    const status = JSON.parse(result.stdout) as { loggedIn?: unknown };
    if (status.loggedIn === false) return "unauthenticated";
    return result.status === 0 && status.loggedIn === true
      ? "authenticated"
      : "unknown";
  } catch {
    return "unknown";
  }
};

export const claudeProcessEnvironment = (
  environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv => {
  const allowed = [
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "CLAUDE_CONFIG_DIR",
    "SYSTEMROOT",
    "COMSPEC",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT"
  ];
  return Object.fromEntries(
    allowed.flatMap((name) =>
      environment[name] ? [[name, environment[name]]] : []
    )
  );
};

export const claudeMcpEntryIsKoedOwned = (
  output: string,
  expectedMcpCli: string,
  expectedKoedHome: string,
  windowsCommand?: string
): boolean => {
  const entry = parseClaudeOwnedMcpEntry(
    output,
    expectedMcpCli,
    expectedKoedHome
  );
  return (
    !!entry &&
    (!windowsCommand ||
      (entry.command === windowsCommand &&
        entry.environment.some(
          ([name, value]) => name === "ELECTRON_RUN_AS_NODE" && value === "1"
        )))
  );
};

const claudeMcpAddArgs = (mcpName: string, entry: ClaudeMcpEntry) => [
  "mcp",
  "add",
  "--scope",
  "user",
  mcpName,
  ...entry.environment.flatMap(([name, value]) => [
    "--env",
    `${name}=${value}`
  ]),
  "--",
  entry.command,
  ...entry.args
];

const claudeMcpLookupConfirmsAbsent = (
  result: ReturnType<SpawnSyncLike>
): boolean =>
  result.status !== 0 &&
  !result.error &&
  /(?:not found|does not exist|no .*mcp|unknown .*server|not configured)/i.test(
    `${result.stdout ?? ""}\n${result.stderr ?? ""}`
  );

export const removeClaude = (
  environment: NodeJS.ProcessEnv = process.env,
  spawnSync: SpawnSyncLike = nodeSpawnSync
): KoedServerSetupClaudeResult => {
  const paths = resolveKoedServerPaths(environment);
  const settingsPath = resolveClaudeSettingsPath(environment);
  let executable = environment.KOED_CLAUDE_CODE_EXECUTABLE?.trim() || "claude";
  const mcpName = environment.MEMORY_MCP_NAME?.trim() || "koed";
  const checkedAt = new Date().toISOString();
  const base = {
    command: `${executable} mcp remove --scope user ${mcpName}`,
    koedHome: paths.koedHome,
    checkedAt,
    settingsPath
  };
  let originalSettings: string | null = null;
  let registrySnapshot;
  let removedMcp = false;
  let previousMcp: ClaudeMcpEntry | null = null;
  let backgroundSnapshot: ClaudeBackgroundJournalSnapshot | undefined;
  try {
    assertAiClientRegistryWritable(environment);
    executable = resolveClaudeExecutablePath(environment);
    registrySnapshot = captureAiClientRegistry(environment);
    originalSettings = existsSync(settingsPath)
      ? readFileSync(settingsPath, "utf8")
      : null;
    const settings: ClaudeSettings = originalSettings
      ? (JSON.parse(originalSettings) as ClaudeSettings)
      : {};
    backgroundSnapshot = captureClaudeBackgroundJournal(paths.koedHome);
    const backgroundRemoval = removeClaudeBackgroundRecall(
      settings,
      settingsPath,
      backgroundSnapshot
    );
    const childEnvironment = claudeProcessEnvironment(environment);
    const windows = claudeWindowsRegistration(paths.koedHome, mcpName);
    const runtime = windows ?? resolveKoedAppRuntime(paths, environment);
    const existingMcp = spawnClaude(
      spawnSync,
      executable,
      ["mcp", "get", mcpName],
      {
        encoding: "utf8",
        env: childEnvironment,
        timeout: 10_000
      }
    );
    if (existingMcp.error) {
      throw new Error(`Claude MCP lookup failed: ${existingMcp.error.message}`);
    }
    if (
      existingMcp.status === 0 &&
      !claudeMcpEntryIsKoedOwned(
        existingMcp.stdout ?? "",
        runtime.mcpCli,
        paths.koedHome,
        windows?.command
      )
    ) {
      throw new Error(
        `Claude Code MCP server ${mcpName} is unrelated to Koed; it was not removed.`
      );
    }
    if (
      existingMcp.status !== 0 &&
      !claudeMcpLookupConfirmsAbsent(existingMcp)
    ) {
      throw new Error(
        existingMcp.stderr?.trim() ||
          "Claude MCP lookup failed; absence could not be confirmed."
      );
    }
    if (existingMcp.status === 0) {
      previousMcp = parseClaudeOwnedMcpEntry(
        existingMcp.stdout ?? "",
        runtime.mcpCli,
        paths.koedHome
      );
      const removed = spawnClaude(
        spawnSync,
        executable,
        ["mcp", "remove", "--scope", "user", mcpName],
        { encoding: "utf8", env: childEnvironment, timeout: 10_000 }
      );
      if (removed.error || removed.status !== 0) {
        throw new Error(
          removed.error?.message ??
            removed.stderr?.trim() ??
            "Claude MCP removal failed."
        );
      }
      removedMcp = true;
    }
    for (const eventName of CLAUDE_HOOK_EVENTS) {
      const remaining = withoutKoedHook(
        settings.hooks?.[eventName],
        runtime.captureHook,
        windows?.hook
      );
      if (remaining.length > 0) settings.hooks![eventName] = remaining;
      else delete settings.hooks?.[eventName];
    }
    if (settings.hooks && Object.keys(settings.hooks).length === 0) {
      delete settings.hooks;
    }
    if (existsSync(settingsPath)) {
      writeClaudeSettings(
        settingsPath,
        `${JSON.stringify(settings, null, 2)}\n`,
        backgroundSnapshot.content !== null
      );
    }
    writeClaudeBackgroundJournal(backgroundSnapshot, backgroundRemoval.journal);
    removeExplicitAiClient({ environment, driverId: "claude" });
    return {
      ...base,
      ok: true,
      state: "healthy",
      stdout:
        "Claude Code integration removed; unrelated settings were preserved."
    };
  } catch (error) {
    const failures = [error instanceof Error ? error.message : String(error)];
    if (originalSettings !== null) {
      try {
        writeClaudeSettings(
          settingsPath,
          originalSettings,
          Boolean(backgroundSnapshot?.content)
        );
      } catch (restoreError) {
        failures.push(
          `Claude settings rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    if (backgroundSnapshot) {
      try {
        writeClaudeBackgroundJournal(
          backgroundSnapshot,
          backgroundSnapshot.content
        );
      } catch (restoreError) {
        failures.push(
          `Claude background recall journal rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    if (removedMcp && previousMcp) {
      try {
        const restored = spawnClaude(
          spawnSync,
          executable,
          claudeMcpAddArgs(mcpName, previousMcp),
          {
            encoding: "utf8",
            env: claudeProcessEnvironment(environment),
            timeout: 15_000
          }
        );
        if (restored.error || restored.status !== 0) {
          throw (
            restored.error ??
            new Error(restored.stderr?.trim() || "restore failed")
          );
        }
      } catch (restoreError) {
        failures.push(
          `Claude MCP rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    if (registrySnapshot) {
      try {
        restoreAiClientRegistry(environment, registrySnapshot);
      } catch (restoreError) {
        failures.push(
          `AI Client registry rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    return {
      ...base,
      ok: false,
      state: "needs_attention",
      error: failures.join(" "),
      action: "Fix Koed-owned Claude Code settings, then retry removal."
    };
  }
};

export const setupClaude = async (
  environment: NodeJS.ProcessEnv = process.env,
  spawnSync: SpawnSyncLike = nodeSpawnSync,
  options: {
    backgroundRecall?: boolean;
    desktopRuntimeCapability?: DesktopRuntimeCapability;
  } = {}
): Promise<KoedServerSetupClaudeResult> => {
  const paths = resolveKoedServerPaths(environment);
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
          options.desktopRuntimeCapability
        )
      : resolveKoedAppRuntime(paths, environment);
  let executable = environment.KOED_CLAUDE_CODE_EXECUTABLE?.trim() || "claude";
  const settingsPath = resolveClaudeSettingsPath(environment);
  const mcpName = environment.MEMORY_MCP_NAME?.trim() || "koed";
  const nodeCommand = environment.MEMORY_NODE_COMMAND?.trim() || "node";
  const checkedAt = new Date().toISOString();
  const command = `${executable} mcp add --scope user ${mcpName}`;
  let originalSettings: string | null = null;
  let registrySnapshot;
  let previousMcp: ClaudeMcpEntry | null = null;
  let backgroundSnapshot: ClaudeBackgroundJournalSnapshot | undefined;
  let previousMcpJson: string | undefined;
  let previousMcpConfigPath: string | undefined;
  let attemptedMcpRemoval = false;
  let attemptedMcpAdd = false;
  const failure = (
    error: string,
    action: string,
    output?: { stdout?: string | null; stderr?: string | null }
  ): KoedServerSetupClaudeResult => ({
    ok: false,
    state: "needs_attention",
    command,
    koedHome: paths.koedHome,
    checkedAt,
    settingsPath,
    profileConfigured: false,
    authenticationState: "unknown",
    executionCapabilities: "unavailable",
    ...(output?.stdout?.trim() ? { stdout: output.stdout.trim() } : {}),
    ...(output?.stderr?.trim() ? { stderr: output.stderr.trim() } : {}),
    error,
    action
  });

  try {
    assertAiClientRegistryWritable(environment);
    executable = resolveClaudeExecutablePath(environment);
    if (!existsSync(runtime.mcpCli) || !existsSync(runtime.captureHook)) {
      return failure(
        "Koed's Claude Code integration artifacts are missing.",
        "Repair Koed, then set up Claude Code integration again."
      );
    }
    const childEnvironment = claudeProcessEnvironment(environment);
    const version = spawnClaude(spawnSync, executable, ["--version"], {
      encoding: "utf8",
      env: childEnvironment,
      timeout: 5_000
    });
    if (
      version.error ||
      version.status !== 0 ||
      !isSupportedClaudeCodeVersion(version.stdout?.trim() ?? "")
    ) {
      return failure(
        `Claude Code ${version.stdout?.trim() || "version"} is unavailable or unsupported.`,
        `Install Claude Code ${MINIMUM_CLAUDE_CODE_VERSION} or newer, then try again.`,
        version
      );
    }
    const auth = spawnClaude(
      spawnSync,
      executable,
      ["auth", "status", "--json"],
      {
        encoding: "utf8",
        env: childEnvironment,
        timeout: 10_000
      }
    );
    const authenticationState = claudeAuthenticationState(auth);

    registrySnapshot = captureAiClientRegistry(environment);
    originalSettings = existsSync(settingsPath)
      ? readFileSync(settingsPath, "utf8")
      : null;
    const settings: ClaudeSettings = originalSettings
      ? (JSON.parse(originalSettings) as ClaudeSettings)
      : {};
    const background = options.backgroundRecall
      ? (() => {
          backgroundSnapshot = captureClaudeBackgroundJournal(paths.koedHome);
          return configureClaudeBackgroundRecall(
            settings,
            environment,
            settingsPath,
            backgroundSnapshot
          );
        })()
      : undefined;
    settings.hooks ??= {};
    const windows = claudeWindowsRegistration(paths.koedHome, mcpName, {
      runtime,
      capability: options.desktopRuntimeCapability
    });
    const hookCommand =
      windows?.hook ??
      [
        nodeCommand,
        runtime.captureHook,
        "--source",
        "claude",
        "--koed-home",
        paths.koedHome,
        "--memory-tool",
        `mcp__${mcpName}__memory_answer`
      ]
        .map((value) => JSON.stringify(value))
        .join(" ");

    const existingMcp = spawnClaude(
      spawnSync,
      executable,
      ["mcp", "get", mcpName],
      {
        encoding: "utf8",
        env: childEnvironment,
        timeout: 10_000
      }
    );
    if (existingMcp.status === 0) {
      // Keep the exact user-scoped entry for rollback, including non-stdio
      // transports and argument boundaries that `mcp get` does not preserve.
      const configPath = environment.CLAUDE_CONFIG_DIR?.trim()
        ? resolve(environment.CLAUDE_CONFIG_DIR, ".claude.json")
        : resolve(environment.HOME?.trim() || homedir(), ".claude.json");
      previousMcpConfigPath = configPath;
      if (existsSync(configPath)) {
        const config = JSON.parse(readFileSync(configPath, "utf8")) as {
          mcpServers?: Record<string, unknown>;
        };
        const entry = config.mcpServers?.[mcpName];
        if (entry) previousMcpJson = JSON.stringify(entry);
      }
      previousMcp = parseClaudeOwnedMcpEntry(
        existingMcp.stdout ?? "",
        runtime.mcpCli,
        paths.koedHome
      );
      if (!previousMcpJson && !previousMcp) {
        return failure(
          "Claude Code MCP entry could not be read for safe replacement.",
          "Inspect the existing Claude MCP entry, then retry setup."
        );
      }
      // Removal may take effect before the CLI reports an error or timeout.
      attemptedMcpRemoval = true;
      const remove = spawnClaude(
        spawnSync,
        executable,
        ["mcp", "remove", "--scope", "user", mcpName],
        {
          encoding: "utf8",
          env: childEnvironment,
          timeout: 10_000
        }
      );
      if (remove.error || remove.status !== 0) {
        throw new Error(
          remove.error?.message ??
            remove.stderr?.trim() ??
            "Claude MCP removal failed."
        );
      }
    }
    attemptedMcpAdd = true;
    const add = spawnClaude(
      spawnSync,
      executable,
      claudeMcpAddArgs(mcpName, {
        command: windows?.command ?? nodeCommand,
        args: [runtime.mcpCli],
        environment: windows
          ? [
              ["KOED_HOME", paths.koedHome],
              ["ELECTRON_RUN_AS_NODE", "1"]
            ]
          : [["KOED_HOME", paths.koedHome]]
      }),
      {
        encoding: "utf8",
        env: childEnvironment,
        timeout: 15_000
      }
    );
    if (add.error || add.status !== 0) {
      throw new Error(
        add.error?.message ?? add.stderr?.trim() ?? "Claude MCP setup failed."
      );
    }
    for (const eventName of CLAUDE_HOOK_EVENTS) {
      settings.hooks[eventName] = [
        ...withoutKoedHook(
          settings.hooks[eventName],
          runtime.captureHook,
          windows?.hook
        ),
        {
          ...(eventName === "PreToolUse"
            ? { matcher: `mcp__${mcpName}__memory_answer` }
            : {}),
          hooks: [{ type: "command", command: hookCommand, timeout: 3 }]
        }
      ];
    }
    mkdirSync(dirname(settingsPath), { recursive: true, mode: 0o700 });
    if (backgroundSnapshot && background)
      writeClaudeBackgroundJournal(backgroundSnapshot, background.journal);
    writeClaudeSettings(
      settingsPath,
      `${JSON.stringify(settings, null, 2)}\n`,
      Boolean(options.backgroundRecall)
    );
    const registered = registerExplicitAiClient({
      environment,
      driverId: "claude",
      executablePath: executable,
      displayName: "Claude Code",
      configHome: environment.CLAUDE_CONFIG_DIR
    });
    if (!registered) throw new Error("Claude Code registration failed.");

    const authenticated = authenticationState === "authenticated";
    return {
      ok: true,
      state: authenticated ? "healthy" : "needs_attention",
      command,
      koedHome: paths.koedHome,
      checkedAt,
      settingsPath,
      profileConfigured: true,
      ...(background ? { backgroundRecall: background.report } : {}),
      authenticationState,
      executionCapabilities: authenticated ? "ready" : "unavailable",
      ...(!authenticated
        ? {
            action:
              "Run `claude auth login`, then refresh capabilities. Claude Desktop sign-in does not authenticate Claude Code."
          }
        : {}),
      ...(add.stdout?.trim() ? { stdout: add.stdout.trim() } : {}),
      ...(add.stderr?.trim() ? { stderr: add.stderr.trim() } : {})
    };
  } catch (error) {
    const failures = [error instanceof Error ? error.message : String(error)];
    if (backgroundSnapshot) {
      try {
        writeClaudeBackgroundJournal(
          backgroundSnapshot,
          backgroundSnapshot.content
        );
      } catch (restoreError) {
        failures.push(
          `Claude background recall journal rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    let previousMcpUnchanged = false;
    if (!attemptedMcpAdd && previousMcpJson && previousMcpConfigPath) {
      try {
        const config = JSON.parse(
          readFileSync(previousMcpConfigPath, "utf8")
        ) as {
          mcpServers?: Record<string, unknown>;
        };
        previousMcpUnchanged =
          JSON.stringify(config.mcpServers?.[mcpName]) === previousMcpJson;
      } catch {
        // A missing or unreadable entry still needs a restoration attempt.
      }
    }
    // A failed or timed-out add may still have written the replacement.
    if (attemptedMcpAdd) {
      try {
        const removed = spawnClaude(
          spawnSync,
          executable,
          ["mcp", "remove", "--scope", "user", mcpName],
          {
            encoding: "utf8",
            env: claudeProcessEnvironment(environment),
            timeout: 15_000
          }
        );
        if (removed.error || removed.status !== 0) {
          throw (
            removed.error ??
            new Error(removed.stderr?.trim() || "remove failed")
          );
        }
      } catch (rollbackError) {
        failures.push(
          `Claude MCP rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
        );
      }
    }
    if (
      attemptedMcpRemoval &&
      !previousMcpUnchanged &&
      (previousMcpJson || previousMcp)
    ) {
      try {
        const restored = spawnClaude(
          spawnSync,
          executable,
          previousMcpJson
            ? ["mcp", "add-json", "--scope", "user", mcpName, previousMcpJson]
            : claudeMcpAddArgs(mcpName, previousMcp!),
          {
            encoding: "utf8",
            env: claudeProcessEnvironment(environment),
            timeout: 15_000
          }
        );
        if (restored.error || restored.status !== 0) {
          throw (
            restored.error ??
            new Error(restored.stderr?.trim() || "restore failed")
          );
        }
      } catch (restoreError) {
        failures.push(
          `Claude MCP rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    if (originalSettings !== null) {
      try {
        writeClaudeSettings(
          settingsPath,
          originalSettings,
          Boolean(options.backgroundRecall)
        );
      } catch (restoreError) {
        failures.push(
          `Claude settings rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    } else if (existsSync(settingsPath)) {
      try {
        unlinkSync(settingsPath);
      } catch (restoreError) {
        failures.push(
          `Claude settings rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    if (registrySnapshot) {
      try {
        restoreAiClientRegistry(environment, registrySnapshot);
      } catch (restoreError) {
        failures.push(
          `AI Client registry rollback failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        );
      }
    }
    return failure(
      failures.join(" "),
      "Fix Claude Code settings permissions or malformed settings, then repair the integration."
    );
  }
};
