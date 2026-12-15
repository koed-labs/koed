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
import { readAiClientConnections } from "@koed-labs/shared/ai-client-connections";
import { assertWindowsAntigravityProfile } from "@koed-labs/shared/windows-runtime";
import {
  ExecutableNotFoundError,
  resolveExecutablePath
} from "./ai-client-registry.js";
import { readAntigravityAppVersion } from "./antigravity-app-version.js";
import {
  resolveKoedAppRuntime,
  resolveKoedAppRuntimeExecution
} from "./app-runtime.js";
import type { DesktopRuntimeCapability } from "./desktop-runtime-capability.js";
import { resolveKoedServerPaths } from "./paths.js";
import { resolveVerifiedPackagedRuntime } from "./service-runtime-selection.js";
import { windowsHookCommand } from "./codex-config-block.mjs";
import {
  supportsWindowsClientSetup,
  windowsClientConfig
} from "./windows-client-integration.js";

const integrationKey = "koed";
type AntigravitySurface = "cli" | "app";
const surfaces = ["cli", "app"] as const;
const hookKey = (surface: AntigravitySurface) =>
  surface === "app" ? "koed-app" : integrationKey;
const surfaceLabel = (surface: AntigravitySurface) =>
  surface === "app" ? "Antigravity App" : "Antigravity CLI";
const otherSurface = (surface: AntigravitySurface) =>
  surface === "app" ? "cli" : "app";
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
    clientVersion: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/)
      .optional(),
    surface: z.enum(["cli", "app"]).default("cli"),
    startupFolderHook: z.literal(true).optional(),
    invocationScopeHook: z.literal(true).optional(),
    node: absolutePath,
    windowsLauncher: absolutePath.optional(),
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
    // The App creates an empty MCP config before the first server is added.
    if (path.basename(file) === "mcp_config.json" && text.trim() === "")
      return { file, text, value: {} };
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
const commit = <T extends { ok: boolean }>(
  changes: Array<{ before: FileSnapshot; value: ObjectRecord | null }>,
  verify: () => T
) => {
  const written: Array<{ before: FileSnapshot; text: string | null }> = [];
  let verified = false;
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
    const result = verify();
    verified = result.ok;
    return result;
  } finally {
    if (!verified) {
      for (const { before, text } of written.reverse()) {
        if (readSnapshot(before.file).text === text)
          save(before.file, before.text);
      }
    }
  }
};

const registrationPath = (koedHome: string, surface: AntigravitySurface) =>
  path.join(koedHome, "config", `antigravity-${surface}.json`);
const registrationFrom = (
  snapshot: FileSnapshot,
  koedHome: string,
  surface: AntigravitySurface
): Registration | null => {
  if (snapshot.text === null) return null;
  const registration = registrationSchema.parse(snapshot.value);
  if (registration.koedHome !== koedHome || registration.surface !== surface)
    throw new Error(
      "Antigravity registration belongs to a different KOED_HOME."
    );
  return registration;
};

export const readAntigravityCaptureRegistration = (
  koedHome: string,
  surface: AntigravitySurface = "cli"
) =>
  registrationFrom(
    readSnapshot(registrationPath(koedHome, surface)),
    koedHome,
    surface
  );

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

const memoryProfileSelection = z.object({ version: z.literal(1) }).strict();

const memoryProfileConfigDir = (koedHome: string) => {
  if (process.platform === "win32") {
    assertWindowsAntigravityProfile(koedHome, false);
    return path.join(koedHome, "config");
  }
  try {
    const config = path.join(realpathSync(koedHome), "config");
    const state = lstatSync(config);
    if (
      !state.isDirectory() ||
      state.uid !== process.getuid?.() ||
      state.mode & 0o022
    )
      throw new Error(
        "Koed configuration must be owned by the current User and not writable by others."
      );
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};
const memoryProfileSelectionPath = (config: string) =>
  path.join(config, "antigravity-memory-profile.json");

const privateMemoryProfileHome = (config: string, create = false) => {
  // Keep native credential state with the other AI Client profiles, not
  // alongside the Koed configuration record that selects this profile.
  const integrations = path.join(path.dirname(config), "integrations");
  if (create) mkdirSync(integrations, { recursive: true, mode: 0o700 });
  const home = path.join(integrations, "antigravity-memory");
  if (process.platform === "win32") {
    if (!lstatSync(integrations).isDirectory())
      throw new Error("Expected a local integrations directory.");
    if (create) {
      const { APPDATA, LOCALAPPDATA } =
        windowsAntigravityProfileEnvironment(home);
      for (const dir of [home, path.dirname(APPDATA), APPDATA, LOCALAPPDATA]) {
        mkdirSync(dir, { recursive: true });
        if (!lstatSync(dir).isDirectory())
          throw new Error("Expected a private profile directory.");
      }
    }
    assertWindowsAntigravityProfile(path.dirname(config), true);
    return home;
  }
  const parent = lstatSync(integrations);
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid?.() ||
    parent.mode & 0o022
  )
    throw new Error(
      "Koed integrations must be owned by the current User and not writable by others."
    );
  if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
  const state = lstatSync(home);
  if (
    !state.isDirectory() ||
    state.uid !== process.getuid?.() ||
    state.mode & 0o077
  )
    throw new Error(
      "Antigravity Memory Model profile must be a private directory owned by the current User."
    );
  return home;
};

export const readAntigravityMemoryProfileHome = (
  koedHome: string
): string | null => {
  if (!supportedPlatform()) return null;
  const selection = readSnapshot(
    memoryProfileSelectionPath(path.join(koedHome, "config"))
  );
  if (selection.text === null) return null;
  const config = memoryProfileConfigDir(koedHome);
  if (!config) throw new Error("Antigravity Memory Model profile disappeared.");
  memoryProfileSelection.parse(selection.value);
  return privateMemoryProfileHome(config);
};

// Overriding HOME does not isolate the native Keychain. Keep the credentials
// for this profile in the same private HOME as the rest of its state.
export const antigravityMemoryFileTokenStorage =
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";

export const windowsAntigravityProfileEnvironment = (home: string) => ({
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.win32.join(home, "AppData", "Roaming"),
  LOCALAPPDATA: path.win32.join(home, "AppData", "Local"),
  TEMP: home,
  TMP: home,
  [antigravityMemoryFileTokenStorage]: "1"
});

// PowerShell's ProcessStartInfo keeps the private profile out of the calling shell.
function windowsProfileLogin(home: string, executable: string) {
  const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  return [
    "& { $p = [System.Diagnostics.ProcessStartInfo]::new()",
    "$p.UseShellExecute = $false",
    "$p.FileName = " + literal(executable),
    "$p.WorkingDirectory = " + literal(home),
    "$p.Arguments = 'acp --login'",
    ...Object.entries(windowsAntigravityProfileEnvironment(home)).map(
      ([key, value]) => `$p.EnvironmentVariables['${key}'] = ${literal(value)}`
    ),
    "[System.Diagnostics.Process]::Start($p).WaitForExit() }"
  ].join("; ");
}

export const configureAntigravityMemoryProfile = (
  koedHome: string,
  enabled: boolean
) => {
  if (!enabled) {
    // Antigravity owns its login and work history. Changing the selection
    // must not delete or inspect either.
    const file = memoryProfileSelectionPath(path.join(koedHome, "config"));
    try {
      lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const config = memoryProfileConfigDir(koedHome);
    if (config) rmSync(memoryProfileSelectionPath(config), { force: true });
    return null;
  }
  const config = memoryProfileConfigDir(koedHome);
  const registration = readAntigravityCaptureRegistration(koedHome);
  if (!registration || !config)
    throw new Error("Connect Antigravity CLI first.");
  const home = privateMemoryProfileHome(config, true);
  if (home === registration.home)
    throw new Error(
      "Use a separate Antigravity Memory Model profile, not the Capture profile."
    );
  assertAntigravityMemoryProfile(koedHome, home);
  save(
    memoryProfileSelectionPath(config),
    JSON.stringify({ version: 1 }) + "\n"
  );
  return {
    loginCommand:
      process.platform === "win32"
        ? windowsProfileLogin(home, registration.executablePath)
        : `(umask 077 && cd ${shellQuote(home)} && HOME=${shellQuote(home)} ${antigravityMemoryFileTokenStorage}=1 ${shellQuote(registration.executablePath)} acp --login)`
  };
};

const nativeHooks = ({
  windowsLauncher,
  node,
  hook,
  koedHome,
  electronAsNode,
  surface,
  invocationScopeHook,
  startupFolderHook
}: Pick<
  Registration,
  | "node"
  | "windowsLauncher"
  | "hook"
  | "koedHome"
  | "electronAsNode"
  | "surface"
  | "invocationScopeHook"
  | "startupFolderHook"
>) => {
  const source =
    surface === "app" ? "--source=antigravity-app" : "--source=antigravity";
  const command = windowsLauncher
    ? `${windowsHookCommand(windowsLauncher, koedHome, integrationKey)} ${source}`
    : `${electronAsNode ? "ELECTRON_RUN_AS_NODE=1 " : ""}${[node, hook, source, "--koed-home", koedHome].map(shellQuote).join(" ")}`;
  const entry = { command, timeout: 2 };
  const invocationScope = invocationScopeHook
    ? {
        PreInvocation: [entry],
        PreToolUse: [
          {
            matcher: "^(call_mcp_tool|mcp_koed_memory_answer)$",
            hooks: [{ ...entry, command: `${command} --antigravity-recall` }]
          }
        ]
      }
    : {};
  return surface === "app"
    ? {
        ...(startupFolderHook ? { SessionStart: [entry] } : {}),
        ...invocationScope,
        Stop: [entry]
      }
    : {
        SessionStart: [entry],
        ...invocationScope,
        PostToolUse: [{ matcher: ".*", hooks: [entry] }],
        Stop: [entry]
      };
};

const nativeMcp = ({
  node,
  mcp,
  koedHome,
  electronAsNode
}: Pick<Registration, "node" | "mcp" | "koedHome" | "electronAsNode">) => ({
  command: node,
  args: [mcp],
  disabled: false,
  env: {
    KOED_HOME: koedHome,
    ...(electronAsNode ? { ELECTRON_RUN_AS_NODE: "1" } : {})
  }
});

const nativeEntries = (registration: Registration) => ({
  hooks: nativeHooks(registration),
  mcp: nativeMcp(registration)
});

const mcpServers = (snapshot: FileSnapshot): ObjectRecord =>
  snapshot.value.mcpServers === undefined
    ? {}
    : recordSchema.parse(snapshot.value.mcpServers);

// Match the full configuration Koed generated. The runtime paths can belong
// to a previous installation, even when they no longer exist.
const generatedHookHome = (value: unknown, surface: AntigravitySurface) => {
  const stop = z
    .object({ Stop: z.tuple([z.object({ command: z.string().max(16_500) })]) })
    .safeParse(value);
  if (!stop.success) return undefined;
  const command = stop.data.Stop[0].command;
  if (process.platform === "win32") {
    const match =
      /^([A-Za-z]:\/)"([^"]+\/koed-capture-hook\.exe)" --koed-home "([^"]+)" --memory-tool mcp__koed__memory_answer --source=antigravity(?:-app)?$/.exec(
        command
      );
    if (!match) return undefined;
    const koedHome = path.normalize(match[3]!);
    const windowsLauncher = match[1]! + match[2]!;
    if (!absolutePath.safeParse(koedHome).success) return undefined;
    const entries = recordSchema.parse(value);
    return isDeepStrictEqual(
      value,
      nativeHooks({
        surface,
        windowsLauncher,
        koedHome,
        node: "",
        hook: "",
        electronAsNode: true,
        startupFolderHook: Object.hasOwn(entries, "SessionStart")
          ? true
          : undefined,
        invocationScopeHook: Object.hasOwn(entries, "PreInvocation")
          ? true
          : undefined
      })
    )
      ? koedHome
      : undefined;
  }
  // Read the shell-quoted paths without executing the existing command.
  const paths =
    /^(ELECTRON_RUN_AS_NODE=1 )?'((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)' '--source=antigravity(?:-app)?' '--koed-home' '((?:[^']|'\\'')*)'$/.exec(
      command
    );
  if (!paths) return undefined;
  const node = paths[2]!.replaceAll("'\\''", "'");
  const hook = paths[3]!.replaceAll("'\\''", "'");
  const koedHome = paths[4]!.replaceAll("'\\''", "'");
  if (
    !absolutePath.safeParse(node).success ||
    !absolutePath.safeParse(hook).success ||
    !hook.endsWith("/mcp-server/dist/capture-hook.js") ||
    !absolutePath.safeParse(koedHome).success
  )
    return undefined;
  const entries = recordSchema.parse(value);
  return isDeepStrictEqual(
    value,
    nativeHooks({
      surface,
      node,
      hook,
      koedHome,
      electronAsNode: !!paths[1],
      startupFolderHook: Object.hasOwn(entries, "SessionStart")
        ? true
        : undefined,
      invocationScopeHook: Object.hasOwn(entries, "PreInvocation")
        ? true
        : undefined
    })
  )
    ? koedHome
    : undefined;
};

const generatedMcpHome = (value: unknown) => {
  const parsed = z
    .object({
      command: absolutePath,
      args: z.tuple([absolutePath]),
      env: z.object({
        KOED_HOME: absolutePath,
        ELECTRON_RUN_AS_NODE: z.literal("1").optional()
      })
    })
    .safeParse(value);
  if (!parsed.success) return undefined;
  const {
    command: node,
    args: [mcp],
    env
  } = parsed.data;
  return mcp.split(path.sep).join("/").endsWith("/mcp-server/dist/cli.js") &&
    isDeepStrictEqual(
      value,
      nativeMcp({
        node,
        mcp,
        koedHome: env.KOED_HOME,
        electronAsNode: env.ELECTRON_RUN_AS_NODE === "1"
      })
    )
    ? env.KOED_HOME
    : undefined;
};

const assertOwnedOrMissing = (
  value: unknown,
  expected: unknown,
  file: string,
  label = "Antigravity"
) => {
  if (
    value !== undefined &&
    (expected === undefined || !isDeepStrictEqual(value, expected))
  )
    throw new Error(
      `${label} ${file} contains a Koed entry this installation does not own. It was not overwritten.`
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
  if (process.platform === "win32") {
    assertWindowsAntigravityProfile(koedHome, true);
    if (home !== path.join(koedHome, "integrations", "antigravity-memory"))
      throw new Error("Expected the private Antigravity Memory Model profile.");
  }
  const profile = profileDirectory(home);
  const gemini = path.join(home, ".gemini");
  const legacy = path.join(gemini, "antigravity-cli");
  const registration = readAntigravityCaptureRegistration(koedHome);
  const owned =
    registration?.home === home ? nativeEntries(registration) : undefined;
  const appRegistration = readAntigravityCaptureRegistration(koedHome, "app");
  const ownedApp =
    appRegistration?.home === home ? nativeEntries(appRegistration) : undefined;
  const requireOwned = (
    entries: ObjectRecord,
    expected: Record<string, unknown[]>
  ) => {
    for (const [key, entry] of Object.entries(entries)) {
      if (
        !Object.hasOwn(expected, key) ||
        !expected[key]?.some(
          (candidate) => candidate && isDeepStrictEqual(entry, candidate)
        )
      ) {
        throw new Error(
          "Antigravity Memory Models require a clean signed-in profile without third-party hooks or MCP servers."
        );
      }
    }
  };
  requireOwned(readSnapshot(path.join(profile, "hooks.json")).value, {
    [integrationKey]: [owned?.hooks],
    [hookKey("app")]: [ownedApp?.hooks]
  });
  requireOwned(
    mcpServers(readSnapshot(path.join(profile, "mcp_config.json"))),
    { [integrationKey]: [owned?.mcp, ownedApp?.mcp] }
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
  koedHome: string,
  surface: AntigravitySurface = "cli",
  environment?: NodeJS.ProcessEnv
): AntigravityIntegrationResult =>
  environment
    ? (inspectAntigravityIntegration(koedHome, surface, environment).result ?? {
        ok: false,
        koedHome,
        error: `${surfaceLabel(surface)} is not installed.`
      })
    : checkAntigravityRegistration(koedHome, surface, true);

const wrongProfile = (surface: AntigravitySurface) =>
  `Remove the existing ${surfaceLabel(surface)} registration before changing profiles.`;

const checkAntigravityRegistration = (
  koedHome: string,
  surface: AntigravitySurface,
  requireExecutable: boolean,
  registration = readAntigravityCaptureRegistration(koedHome, surface)
): AntigravityIntegrationResult => {
  const label = surfaceLabel(surface);
  if (!registration)
    return {
      ok: false,
      koedHome,
      error: `${label} is not configured for this Koed home.`
    };
  const profile = profileDirectory(registration.home);
  const entries = nativeEntries(registration);
  const sibling = readAntigravityCaptureRegistration(
    koedHome,
    otherSurface(surface)
  );
  const activeMcp = mcpServers(
    readSnapshot(path.join(profile, "mcp_config.json"))
  )[integrationKey];
  const activeRegistration = isDeepStrictEqual(activeMcp, entries.mcp)
    ? registration
    : sibling?.home === registration.home &&
        isDeepStrictEqual(activeMcp, nativeEntries(sibling).mcp)
      ? sibling
      : null;
  const hooksMatch = isDeepStrictEqual(
    readSnapshot(path.join(profile, "hooks.json")).value[hookKey(surface)],
    entries.hooks
  );
  const ok =
    registration.invocationScopeHook === true &&
    hooksMatch &&
    !!activeRegistration &&
    [
      ...(requireExecutable ? [registration.executablePath] : []),
      registration.node,
      activeRegistration.node,
      activeRegistration.mcp,
      ...(registration.windowsLauncher ? [registration.windowsLauncher] : []),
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
    ...(registration.clientVersion
      ? { clientVersion: registration.clientVersion }
      : {}),
    ...(ok
      ? {}
      : {
          error: !hooksMatch
            ? `${label} hooks.json is missing the registered hooks or has different entries. Check the file before repairing the integration.`
            : !activeRegistration
              ? `${label} mcp_config.json does not match the Koed registration. Check the file before repairing the integration.`
              : `${label} setup is incomplete. Check the client profile and repair the integration.`
        })
  };
};

const executableOverride = (surface: AntigravitySurface) =>
  surface === "app"
    ? "KOED_ANTIGRAVITY_APP_EXECUTABLE"
    : "KOED_ANTIGRAVITY_EXECUTABLE";

const antigravityHome = (environment: NodeJS.ProcessEnv) =>
  realpathSync(
    (process.platform === "win32"
      ? environment.USERPROFILE
      : environment.HOME) ?? homedir()
  );

const supportedPlatform = () =>
  ["darwin", "linux", "win32"].includes(process.platform);

const antigravityExecutable = (
  environment: NodeJS.ProcessEnv,
  surface: AntigravitySurface = "cli"
) => {
  if (!supportedPlatform())
    throw new Error(
      `${surfaceLabel(surface)} integration supports Windows, macOS and native Linux/WSL only.`
    );
  const home = antigravityHome(environment);
  const search: NodeJS.ProcessEnv = {
    ...environment,
    PATH:
      environment.PATH?.split(path.delimiter)
        .filter(path.isAbsolute)
        .join(path.delimiter) ?? ""
  };
  const override = executableOverride(surface);
  const configured = environment[override]?.trim();
  if (configured && !path.isAbsolute(configured))
    throw new Error(`${override} must be an absolute path.`);
  if (process.platform === "win32") {
    const local =
      environment.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const app = surface === "app";
    const executablePath = resolveExecutablePath(
      configured ?? (app ? "Antigravity.exe" : "agy.exe"),
      search,
      {},
      [
        app
          ? path.join(local, "Programs", "Antigravity")
          : path.join(local, "agy", "bin")
      ]
    );
    if (app && !readAntigravityAppVersion(executablePath)) {
      if (configured)
        throw new Error(
          "Expected the standalone Antigravity App, not the IDE."
        );
      throw new ExecutableNotFoundError(
        "Standalone Antigravity App not found."
      );
    }
    return { home, search, executablePath };
  }
  const installPaths = [
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin"
  ];
  if (surface === "app") {
    installPaths.push(
      ...(process.platform === "darwin"
        ? [
            "/Applications/Antigravity.app/Contents/MacOS",
            path.join(
              home,
              "Applications",
              "Antigravity.app",
              "Contents",
              "MacOS"
            )
          ]
        : [
            "/opt/Antigravity",
            path.join(home, ".local", "opt", "Antigravity-x64")
          ])
    );
  }
  const executablePath = resolveExecutablePath(
    configured ??
      (surface === "app"
        ? process.platform === "darwin"
          ? "Antigravity"
          : "antigravity"
        : "agy"),
    search,
    {},
    installPaths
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

export const detectAntigravityApp = (
  environment: NodeJS.ProcessEnv
): boolean => {
  try {
    antigravityExecutable(environment, "app");
    return true;
  } catch {
    return false;
  }
};

const probeAntigravityCliVersion = ({
  executablePath,
  home,
  search
}: ReturnType<typeof antigravityExecutable>): string | null => {
  const version = spawnSync(executablePath, ["--version"], {
    cwd: home,
    timeout: 4000,
    maxBuffer: 32_768,
    encoding: "utf8",
    windowsHide: true,
    env: {
      HOME: home,
      PATH: search.PATH,
      LANG: search.LANG,
      ...(process.platform === "win32"
        ? {
            USERPROFILE: home,
            SystemRoot: process.env.SystemRoot,
            LOCALAPPDATA: search.LOCALAPPDATA,
            APPDATA: search.APPDATA,
            TEMP: search.TEMP,
            TMP: search.TMP
          }
        : {})
    },
    stdio: ["ignore", "pipe", "ignore"]
  });
  return version.status === 0
    ? (version.stdout?.match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1] ?? null)
    : null;
};

const cliVersionError = (version: string | null) => {
  if (!version) return "Could not verify the Antigravity CLI version.";
  const [major, minor, patch] = version.split(".").map(Number);
  return major! < 1 ||
    (major === 1 && (minor! < 5 || (minor === 5 && patch! < 21)))
    ? "Antigravity CLI 1.5.21 or newer is required."
    : undefined;
};

const inspectAntigravityInstallation = (
  environment: NodeJS.ProcessEnv,
  surface: AntigravitySurface,
  registeredPath?: string
) => {
  if (!supportedPlatform()) return null;
  let installation: ReturnType<typeof antigravityExecutable>;
  try {
    installation = antigravityExecutable(environment, surface);
  } catch (error) {
    if (!(error instanceof ExecutableNotFoundError)) throw error;
    if (!registeredPath) return null;
    // Desktop can have a shorter PATH than the terminal used for setup.
    // Only treat the installation as absent if its registered file is gone.
    try {
      realpathSync(registeredPath);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw cause;
    }
    const override = executableOverride(surface);
    if (environment[override]?.trim()) throw error;
    installation = antigravityExecutable(
      { ...environment, [override]: registeredPath },
      surface
    );
  }
  return {
    executablePath: installation.executablePath,
    version:
      surface === "cli"
        ? probeAntigravityCliVersion(installation)
        : readAntigravityAppVersion(installation.executablePath)
  };
};

// Desktop and product commands must use the same profile and version.
// An absent installation can be ignored only when its registration still
// belongs to the current profile. A product grant also covers later installs.
export const inspectAntigravityIntegration = (
  koedHome: string,
  surface: AntigravitySurface,
  environment: NodeJS.ProcessEnv
): {
  detected: boolean;
  registered: boolean;
  repairable?: boolean;
  version: string | null;
  // Only a missing installation with no profile conflict can be skipped.
  result: AntigravityIntegrationResult | null;
} => {
  const registration = readAntigravityCaptureRegistration(koedHome, surface);
  const home = antigravityHome(environment);
  const installation = inspectAntigravityInstallation(
    environment,
    surface,
    registration?.home === home ? registration.executablePath : undefined
  );
  const version = installation?.version ?? null;
  const info = {
    detected: !!installation,
    registered: !!registration,
    version
  };
  const currentVersion =
    surface === "cli" && version ? { clientVersion: version } : {};
  const fail = (error: string, repairable = false) => ({
    ...info,
    repairable,
    result: { ok: false, koedHome, error, ...currentVersion }
  });
  if (registration && registration.home !== home)
    return fail(wrongProfile(surface));
  if (!installation) return { ...info, result: null };
  if (!registration) {
    const profile = profileDirectory(home);
    const hooks = readSnapshot(path.join(profile, "hooks.json")).value[
      hookKey(surface)
    ];
    const mcp = mcpServers(readSnapshot(path.join(profile, "mcp_config.json")))[
      integrationKey
    ];
    if (
      (hooks !== undefined || mcp !== undefined) &&
      (hooks === undefined ||
        generatedHookHome(hooks, surface) !== undefined) &&
      (mcp === undefined || generatedMcpHome(mcp) !== undefined)
    )
      return fail("Repair the existing Antigravity integration.", true);
    if (hooks !== undefined)
      return fail(
        `${surfaceLabel(surface)} has an entry in hooks.json without a matching Koed registration.`
      );
  }
  if (surface === "cli") {
    const error = cliVersionError(version);
    if (error) return fail(error);
  }
  if (
    registration &&
    registration.executablePath !== installation.executablePath
  )
    return fail(
      `The ${surfaceLabel(surface)} executable changed. Repair the integration.`
    );
  const result = checkAntigravityRegistration(
    koedHome,
    surface,
    true,
    registration
  );
  return { ...info, result: { ...result, ...currentVersion } };
};

type AntigravitySetupOptions = { replaceKoedIntegration?: boolean };

type AntigravityDiscovery = {
  existing: Registration;
  stillAuthorized: () => boolean;
};

const prepareRegistrations = async (
  environment: NodeJS.ProcessEnv,
  desktopRuntimeCapability: DesktopRuntimeCapability | undefined,
  installed: AntigravitySurface[],
  discovery?: AntigravityDiscovery
) => {
  const paths = resolveKoedServerPaths(environment);
  const installations = installed.map((surface) => {
    const installation = antigravityExecutable(environment, surface);
    const clientVersion =
      surface === "cli" ? probeAntigravityCliVersion(installation) : null;
    if (surface === "cli") {
      const error = cliVersionError(clientVersion);
      if (error) throw new Error(error);
    }
    return { ...installation, surface, clientVersion };
  });
  const first = installations[0];
  if (!first) throw new Error("Antigravity is not installed.");
  const { home, search } = first;
  if (discovery && discovery.existing.home !== home)
    throw new Error(
      "Antigravity discovery resolved a different local profile."
    );
  const runtime = discovery
    ? { mcpCli: discovery.existing.mcp, captureHook: discovery.existing.hook }
    : resolveKoedAppRuntimeExecution() === "packaged"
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
  const windows =
    process.platform === "win32"
      ? windowsClientConfig(paths.koedHome, integrationKey)
      : undefined;
  if (
    windows &&
    ((!discovery && !supportsWindowsClientSetup(desktopRuntimeCapability)) ||
      runtime.mcpCli !== windows.mcpCliPath ||
      runtime.captureHook !== windows.captureHookPath)
  )
    throw new Error(
      "Antigravity requires the selected Windows Desktop runtime."
    );
  const node =
    windows?.nodeCommand ??
    discovery?.existing.node ??
    resolveExecutablePath(
      environment.MEMORY_NODE_COMMAND?.trim() || process.execPath,
      search
    );
  const shared = {
    ...(windows ? { windowsLauncher: windows.windowsLauncher } : {}),
    koedHome: paths.koedHome,
    home,
    node,
    electronAsNode: windows
      ? true
      : (discovery?.existing.electronAsNode ??
        (node === process.execPath && Boolean(process.versions.electron))),
    mcp: runtime.mcpCli,
    hook: runtime.captureHook
  };
  const registrations = installations.map(
    ({ surface, executablePath, clientVersion }) =>
      registrationSchema.parse({
        ...shared,
        version: 1,
        executablePath,
        ...(clientVersion ? { clientVersion } : {}),
        surface,
        ...(surface === "app" ? { startupFolderHook: true } : {}),
        invocationScopeHook: true
      })
  );
  return { paths, home, registrations, server: nativeMcp(shared) };
};

// Both installations share the profile files. Check every receipt and hook
// against the same snapshots before changing either installation.
const planAntigravitySetup = (
  profile: string,
  setup: Awaited<ReturnType<typeof prepareRegistrations>>,
  product: boolean,
  canRecover: (owner: string | undefined) => boolean
) => {
  const {
    paths: { koedHome },
    home,
    registrations,
    server
  } = setup;
  const hooks = readSnapshot(path.join(profile, "hooks.json"));
  const mcp = readSnapshot(path.join(profile, "mcp_config.json"));
  const servers = mcpServers(mcp);
  const activeMcp = servers[integrationKey];
  const nextHooks = { ...hooks.value };
  const receipts = [];
  let ownsMcp = false;
  for (const surface of surfaces) {
    const before = readSnapshot(registrationPath(koedHome, surface));
    const previous = registrationFrom(before, koedHome, surface);
    const registration = registrations.find((item) => item.surface === surface);
    // A product grant covers both registrations, even if one executable is absent.
    if ((product || registration) && previous && previous.home !== home)
      throw new Error(wrongProfile(surface));
    const old = previous?.home === home ? nativeEntries(previous) : null;
    if (old && isDeepStrictEqual(activeMcp, old.mcp)) ownsMcp = true;
    if (!registration) continue;
    const key = hookKey(surface);
    const activeHooks = hooks.value[key];
    if (!canRecover(generatedHookHome(activeHooks, surface)))
      assertOwnedOrMissing(
        activeHooks,
        old?.hooks,
        "hooks.json",
        surfaceLabel(surface)
      );
    nextHooks[key] = nativeHooks(registration);
    receipts.push({ before, value: registration });
  }
  if (!ownsMcp && !canRecover(generatedMcpHome(activeMcp)))
    assertOwnedOrMissing(activeMcp, undefined, "mcp_config.json");
  return [
    { before: hooks, value: nextHooks },
    {
      before: mcp,
      value: {
        ...mcp.value,
        mcpServers: { ...servers, [integrationKey]: server }
      }
    },
    ...receipts
  ];
};

const configureInstallations = async (
  environment: NodeJS.ProcessEnv,
  capability: DesktopRuntimeCapability | undefined,
  target: AntigravitySurface | "product",
  {
    replaceKoedIntegration = false,
    discovery
  }: AntigravitySetupOptions & {
    discovery?: AntigravityDiscovery;
  } = {}
): Promise<AntigravityIntegrationResult> => {
  const installed =
    target === "product"
      ? surfaces.filter((surface) => installedSurface(environment, surface))
      : [target];
  const setup = await prepareRegistrations(
    environment,
    capability,
    installed,
    discovery
  );
  const { koedHome, configDir } = setup.paths;
  const profile = profileDirectory(setup.home, true);
  const unlock = lockfile.lockSync(path.join(profile, "mcp_config.json"), {
    realpath: false
  });
  try {
    if (discovery && !discovery.stillAuthorized())
      return { ok: false, koedHome };
    const changes = planAntigravitySetup(
      profile,
      setup,
      target === "product",
      (owner) =>
        !discovery &&
        owner !== undefined &&
        (owner === koedHome || replaceKoedIntegration)
    );
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    return commit(changes, () =>
      target === "product"
        ? checkAntigravityProductIntegration(koedHome, environment)
        : checkAntigravityIntegration(koedHome, target)
    );
  } finally {
    unlock();
  }
};

export const setupAntigravity = (
  environment: NodeJS.ProcessEnv = process.env,
  capability?: DesktopRuntimeCapability,
  surface: AntigravitySurface = "cli",
  options?: AntigravitySetupOptions & { discovery?: AntigravityDiscovery }
) => configureInstallations(environment, capability, surface, options);

const installedSurface = (
  environment: NodeJS.ProcessEnv,
  surface: AntigravitySurface
) =>
  surface === "cli"
    ? detectAntigravityCli(environment)
    : detectAntigravityApp(environment);

export const checkAntigravityProductIntegration = (
  koedHome: string,
  environment: NodeJS.ProcessEnv = process.env
): AntigravityIntegrationResult => {
  let verified: AntigravityIntegrationResult | undefined;
  let clientVersion: string | undefined;
  const failures: string[] = [];
  for (const surface of surfaces) {
    try {
      const { result } = inspectAntigravityIntegration(
        koedHome,
        surface,
        environment
      );
      if (!result) continue;
      if (surface === "cli") clientVersion = result.clientVersion;
      if (result.ok) verified ??= result;
      else
        failures.push(result.error ?? `${surfaceLabel(surface)} needs repair.`);
    } catch (error) {
      failures.push(
        `${surfaceLabel(surface)}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  if (verified && !failures.length) return verified;
  return {
    ok: false,
    koedHome,
    ...(clientVersion ? { clientVersion } : {}),
    error:
      failures.join(" ") || "Antigravity is not configured for this Koed home."
  };
};

/** A single explicit connect can configure either or both native installations. */
export const setupAntigravityProduct = async (
  environment: NodeJS.ProcessEnv,
  capability?: DesktopRuntimeCapability,
  options?: AntigravitySetupOptions
): Promise<AntigravityIntegrationResult> => {
  try {
    return await configureInstallations(
      environment,
      capability,
      "product",
      options
    );
  } catch (error) {
    return {
      ok: false,
      koedHome: resolveKoedServerPaths(environment).koedHome,
      error: error instanceof Error ? error.message : String(error)
    };
  }
};

/** Discover additional installations only under explicit product-level consent. */
export const discoverConnectedAntigravityInstallations = async (
  environment: NodeJS.ProcessEnv,
  onError: () => void
): Promise<boolean> => {
  const { koedHome } = resolveKoedServerPaths(environment);
  const connection = () =>
    readAiClientConnections(koedHome)?.clients.antigravity;
  const initial = connection();
  if (!initial?.connected || !initial.antigravityUnified) return false;
  const stillAuthorized = () => {
    const current = connection();
    return (
      current?.connected === true &&
      current.antigravityUnified === true &&
      current.revision === initial.revision
    );
  };
  let added = false;
  for (const surface of surfaces) {
    try {
      if (!stillAuthorized()) break;
      if (readAntigravityCaptureRegistration(koedHome, surface)) continue;
      const sibling = otherSurface(surface);
      const existing = readAntigravityCaptureRegistration(koedHome, sibling);
      if (
        !existing ||
        !checkAntigravityRegistration(koedHome, sibling, false).ok
      )
        continue;
      if (!installedSurface(environment, surface)) continue;
      const result = await setupAntigravity(environment, undefined, surface, {
        discovery: { existing, stillAuthorized }
      });
      added ||= result.ok;
    } catch {
      onError();
    }
  }
  return added;
};

export const removeAntigravity = (
  koedHome: string,
  surface: AntigravitySurface = "cli"
) => {
  if (surface === "cli") configureAntigravityMemoryProfile(koedHome, false);
  const stored = readSnapshot(registrationPath(koedHome, surface));
  const registration = registrationFrom(stored, koedHome, surface);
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
    const sibling = readAntigravityCaptureRegistration(
      koedHome,
      otherSurface(surface)
    );
    const siblingMcp =
      sibling?.home === registration.home
        ? nativeEntries(sibling).mcp
        : undefined;
    assertOwnedOrMissing(
      hooks.value[hookKey(surface)],
      old.hooks,
      "hooks.json"
    );
    const newHooks = { ...hooks.value };
    delete newHooks[hookKey(surface)];
    let updateMcp = false;
    if (!siblingMcp) {
      assertOwnedOrMissing(servers[integrationKey], old.mcp, "mcp_config.json");
      delete servers[integrationKey];
      updateMcp = mcp.text !== null;
    } else if (
      isDeepStrictEqual(servers[integrationKey], old.mcp) &&
      !isDeepStrictEqual(servers[integrationKey], siblingMcp)
    ) {
      servers[integrationKey] = siblingMcp;
      updateMcp = true;
    }
    return commit(
      [
        { before: hooks, value: newHooks },
        ...(updateMcp
          ? [{ before: mcp, value: { ...mcp.value, mcpServers: servers } }]
          : []),
        { before: stored, value: null }
      ],
      () => ({ ok: true, koedHome })
    );
  } finally {
    unlock();
  }
};

export const removeAntigravityProduct = (koedHome: string) => {
  let failure: unknown;
  for (const surface of surfaces) {
    try {
      removeAntigravity(koedHome, surface);
    } catch (error) {
      failure ??= error;
    }
  }
  return failure
    ? {
        ok: false,
        koedHome,
        error:
          failure instanceof Error
            ? failure.message
            : "Could not remove Antigravity."
      }
    : { ok: true, koedHome };
};
