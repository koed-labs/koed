import { claudeAgentSdkTokenUsage } from "./claude-token-usage.js";
export { claudeAgentSdkTokenUsage } from "./claude-token-usage.js";
import fs from "node:fs";
import { currentProcessExecutionBackend } from "./process-execution.js";
import { claudeAgentSdkEnvironment } from "./claude-agent-sdk-environment.js";
export { claudeAgentSdkEnvironment } from "./claude-agent-sdk-environment.js";
import os from "node:os";
import path from "node:path";
import { execFile, spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  aiClientCapabilityIds,
  antigravityCliSourceAdapter,
  grokBuildSourceAdapters,
  nodeCliInvocation,
  nodeCliProcessEnvironment,
  sanitizeAiClientDiagnostics,
  type AiClientCapabilityDescriptor,
  type AiClientDiagnostic,
  type AiClientModelCapability,
  type AiClientRecoveryActionId,
  type SupportedMemoryModelDriverId
} from "@koed-labs/shared";
import {
  query,
  type ModelInfo,
  type Options,
  type SDKMessage
} from "@anthropic-ai/claude-agent-sdk";
import {
  checkPiAvailability,
  listPiModels,
  resolvePiExecutable,
  runPiRpcTask
} from "./pi-rpc-runner.js";
import {
  inspectCodexAppServer,
  koedAiClientWorkerDeveloperInstructions,
  resolveCodexAppServerBinary,
  runCodexAppServerJsonTask,
  type CodexAppServerModelOption,
  type CodexAppServerDynamicToolSpec,
  type CodexAppServerDynamicToolCall,
  type CodexAppServerDynamicToolResponse,
  type CodexAppServerRawEvent,
  type CodexThreadTokenUsage
} from "./codex-app-server-runner.js";
import { runCodexSummary } from "./codex-summary-runner.js";
import {
  discoverAntigravityMemoryModels,
  resolveAntigravityMemoryConnection,
  runAntigravityMemoryTask
} from "./antigravity-memory-runner.js";
import {
  discoverGrokBuildModels,
  runGrokBuildMemoryTask
} from "./grok-build-memory-runner.js";
import { AiClientUsageError } from "./ai-client-usage-error.js";

export type AiClientProvider = SupportedMemoryModelDriverId;
export type AiClientTransport =
  | "app_server"
  | "agent_sdk"
  | "pi_rpc"
  | "antigravity_cli"
  | "grok_build_cli";

export interface AiClientRunConfig {
  provider: AiClientProvider;
  aiClientInstanceId?: string;
  model: string;
  modelProvider?: string;
  reasoningEffort: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  executablePath: string;
  clientName: string;
  systemPrompt: string;
  developerInstructions?: string;
  outputSchema?: Record<string, unknown>;
  isolatedSummary?: boolean;
  validateOutput?: (value: unknown) => void;
  dynamicTools?: CodexAppServerDynamicToolSpec[];
  dynamicToolHandler?: (
    call: CodexAppServerDynamicToolCall
  ) => Promise<CodexAppServerDynamicToolResponse>;
  signal?: AbortSignal;
  onProgress?: (status: string) => void;
}

export interface AiClientRunResult {
  text: string;
  model: string;
  modelProvider?: string;
  tokenUsage?: CodexThreadTokenUsage;
  provider?: AiClientProvider;
  aiClientInstanceId?: string;
  transport?: AiClientTransport;
  threadId?: string;
  turnId?: string;
  rawEvents?: CodexAppServerRawEvent[];
  providerEvents?: unknown[];
}

export interface AiClientExecutionIdentity {
  provider: AiClientProvider;
  driverId: AiClientProvider;
  aiClientInstanceId: string;
  modelProvider?: string;
  modelId?: string;
  transport: AiClientTransport;
  sourceRuntime:
    | "codex"
    | "claude-code"
    | "pi"
    | "antigravity-cli"
    | "grok-build-cli";
  sourceKind: "codex" | "claude-code" | "pi" | "antigravity" | "grok-build-cli";
  sourceAdapterVersion:
    | "codex-app-server-v1"
    | "claude-agent-sdk-v1"
    | "pi-rpc-v1"
    | "antigravity-cli-transcript-v1"
    | "grok-build-cli-transcript-v1";
  usageSource: "app_server" | "connector_native";
  connectorClient: AiClientProvider;
}

export const aiClientExecutionIdentity = (
  provider: AiClientProvider,
  aiClientInstanceId = `${provider}.default`,
  model?: { provider?: string; id?: string }
): AiClientExecutionIdentity => {
  if (provider === "antigravity" || provider === "grok-build") {
    const adapter =
      provider === "grok-build"
        ? grokBuildSourceAdapters.cli
        : antigravityCliSourceAdapter;
    return {
      provider,
      driverId: provider,
      aiClientInstanceId,
      ...(model?.provider ? { modelProvider: model.provider } : {}),
      ...(model?.id ? { modelId: model.id } : {}),
      transport:
        provider === "grok-build" ? "grok_build_cli" : "antigravity_cli",
      sourceRuntime: adapter.sourceRuntime,
      sourceKind: adapter.sourceKind,
      sourceAdapterVersion: adapter.sourceAdapterVersion,
      usageSource: "connector_native",
      connectorClient: provider
    };
  }
  return provider === "pi"
    ? {
        provider,
        driverId: provider,
        aiClientInstanceId,
        ...(model?.provider ? { modelProvider: model.provider } : {}),
        ...(model?.id ? { modelId: model.id } : {}),
        transport: "pi_rpc",
        sourceRuntime: "pi",
        sourceKind: "pi",
        sourceAdapterVersion: "pi-rpc-v1",
        usageSource: "connector_native",
        connectorClient: "pi"
      }
    : provider === "claude"
      ? {
          provider,
          driverId: provider,
          aiClientInstanceId,
          ...(model?.provider ? { modelProvider: model.provider } : {}),
          ...(model?.id ? { modelId: model.id } : {}),
          transport: "agent_sdk",
          sourceRuntime: "claude-code",
          sourceKind: "claude-code",
          sourceAdapterVersion: "claude-agent-sdk-v1",
          usageSource: "connector_native",
          connectorClient: "claude"
        }
      : {
          provider,
          driverId: provider,
          aiClientInstanceId,
          ...(model?.provider ? { modelProvider: model.provider } : {}),
          ...(model?.id ? { modelId: model.id } : {}),
          transport: "app_server",
          sourceRuntime: "codex",
          sourceKind: "codex",
          sourceAdapterVersion: "codex-app-server-v1",
          usageSource: "app_server",
          connectorClient: "codex"
        };
};

export interface AiClientTaskDriver {
  id: AiClientProvider;
  runJsonTask(
    prompt: string,
    config: AiClientRunConfig,
    timeoutMs: number
  ): Promise<AiClientRunResult>;
}

export interface AiClientDriverDiscoveryInput {
  instanceId: string;
  environment: NodeJS.ProcessEnv;
  executablePath?: string;
  cwd?: string;
}

export interface AiClientDriverDiscovery {
  installationIdentityHash: string;
  clientVersion: string | null;
  authenticationState: "authenticated" | "unauthenticated" | "unknown";
  healthState: "healthy" | "unavailable" | "incompatible" | "error";
  models: AiClientModelCapability[];
  capabilities: AiClientCapabilityDescriptor[];
  diagnostics: AiClientDiagnostic[];
}

export interface AiClientDriver extends AiClientTaskDriver {
  displayName: string;
  discover(
    input: AiClientDriverDiscoveryInput
  ): Promise<AiClientDriverDiscovery>;
}

export interface ClaudeCodeAvailability {
  available: boolean;
  executablePath: string | null;
  version: string | null;
  authenticated: boolean;
  authenticationState: "authenticated" | "unauthenticated" | "unknown";
  authMethod: string | null;
  apiProvider: string | null;
  error: string | null;
}

export const MINIMUM_SUPPORTED_CLAUDE_CODE_VERSION = "2.1.227";

const numericVersion = (value: string): [number, number, number] | null => {
  const match = value.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:\D|$)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

export const assertClaudeCodeVersionCompatibility = (value: string): void => {
  const actual = numericVersion(value);
  const minimum = numericVersion(MINIMUM_SUPPORTED_CLAUDE_CODE_VERSION)!;
  const comparison = actual
    ? actual.reduce(
        (result, part, index) =>
          result !== 0 ? result : Math.sign(part - minimum[index]!),
        0
      )
    : -1;
  if (comparison < 0) {
    throw new Error(
      `Claude Code ${value.trim() || "version output"} is incompatible. Koed requires Claude Code ${MINIMUM_SUPPORTED_CLAUDE_CODE_VERSION} or newer.`
    );
  }
};

const execFileAsync = promisify(execFile);
const CODEX_VERSION_PROBE_TIMEOUT_MS = 5_000;
const CODEX_VERSION_PROBE_MAX_BUFFER = 16 * 1024;

export const parseCodexVersion = (output: string): string | null => {
  const normalized = [...output]
    .map((character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        ? " "
        : character
    )
    .join("");
  const match = normalized.match(
    /(?:^|[^0-9])v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?![0-9.])/
  );
  return match?.[1] ?? null;
};

export const probeCodexVersion = async (
  executablePath: string,
  environment: NodeJS.ProcessEnv,
  timeoutMs = CODEX_VERSION_PROBE_TIMEOUT_MS
): Promise<string> => {
  const requestedTimeoutMs = Number.isFinite(timeoutMs)
    ? timeoutMs
    : CODEX_VERSION_PROBE_TIMEOUT_MS;
  const boundedTimeoutMs = Math.min(
    CODEX_VERSION_PROBE_TIMEOUT_MS,
    Math.max(1, requestedTimeoutMs)
  );
  const invocation = nodeCliInvocation(executablePath, ["--version"]);
  const result = await execFileAsync(invocation.command, invocation.args, {
    env: nodeCliProcessEnvironment(invocation, environment, environment),
    timeout: boundedTimeoutMs,
    maxBuffer: CODEX_VERSION_PROBE_MAX_BUFFER,
    windowsHide: true,
    encoding: "utf8"
  });
  const version = parseCodexVersion(String(result.stdout));
  if (!version) {
    throw new Error("Codex --version returned no parseable version.");
  }
  return version;
};

export interface ClaudeExecutableDiscoveryOptions {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  isWsl?: boolean;
}

interface ConfirmedClaudeInstallation {
  version: 1;
  executablePath: string;
  installationIdentity: string;
}

const isWslEnvironment = (env: NodeJS.ProcessEnv): boolean =>
  Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) ||
  os.release().toLowerCase().includes("microsoft");

export const isWslWindowsMount = (candidate: string): boolean =>
  /^\/mnt\/[a-z](?:\/|$)/i.test(candidate);

const executableNamesFor = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): string[] => {
  if (platform !== "win32") return ["claude"];
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim().toLowerCase())
    .filter(Boolean);
  return ["", ...new Set(extensions)].map((extension) => `claude${extension}`);
};

export const claudeExecutableInstallationIdentity = (
  executablePath: string
): string => {
  const canonical = fs.realpathSync(executablePath);
  const stat = fs.statSync(canonical);
  return createHash("sha256")
    .update(
      JSON.stringify({
        canonical,
        device: stat.dev,
        inode: stat.ino,
        size: stat.size,
        modifiedMs: stat.mtimeMs
      })
    )
    .digest("hex");
};

const confirmedInstallationPath = (env: NodeJS.ProcessEnv): string =>
  path.resolve(
    env.KOED_CLAUDE_CODE_DISCOVERY_CACHE ??
      path.join(
        env.KOED_HOME ?? path.join(env.HOME ?? os.homedir(), ".koed"),
        "state",
        "claude-code-installation.json"
      )
  );

const readConfirmedInstallation = (
  env: NodeJS.ProcessEnv
): ConfirmedClaudeInstallation | null => {
  const target = confirmedInstallationPath(env);
  try {
    const targetStat = fs.lstatSync(target);
    if (!targetStat.isFile() || targetStat.isSymbolicLink()) return null;
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const value = parsed as Record<string, unknown>;
    if (
      Object.keys(value).sort().join(",") !==
        "executablePath,installationIdentity,version" ||
      value.version !== 1 ||
      typeof value.executablePath !== "string" ||
      !path.isAbsolute(value.executablePath) ||
      typeof value.installationIdentity !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.installationIdentity)
    ) {
      return null;
    }
    if (
      claudeExecutableInstallationIdentity(value.executablePath) !==
      value.installationIdentity
    ) {
      return null;
    }
    return value as unknown as ConfirmedClaudeInstallation;
  } catch {
    return null;
  }
};

const rememberConfirmedInstallation = (
  env: NodeJS.ProcessEnv,
  executablePath: string
): void => {
  const target = confirmedInstallationPath(env);
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  const value: ConfirmedClaudeInstallation = {
    version: 1,
    executablePath,
    installationIdentity: claudeExecutableInstallationIdentity(executablePath)
  };
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600
  });
  fs.renameSync(temporary, target);
};

const executableOnPath = (
  env: NodeJS.ProcessEnv,
  names: string[],
  options: { platform: NodeJS.Platform; isWsl: boolean }
): string | undefined => {
  const pathValue = env.PATH;
  if (!pathValue) {
    return undefined;
  }
  const delimiter = options.platform === "win32" ? ";" : ":";
  for (const directory of pathValue.split(delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    for (const name of names) {
      const candidate = path.resolve(directory, name);
      if (options.isWsl && isWslWindowsMount(candidate)) continue;
      try {
        if (fs.statSync(candidate).isFile()) {
          if (options.platform !== "win32") {
            fs.accessSync(candidate, fs.constants.X_OK);
          }
          return fs.realpathSync(candidate);
        }
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return undefined;
};

const WINDOWS_CLAUDE_SHIM_EXTENSIONS = new Set([".cmd", ".bat", ".ps1"]);

export const resolveClaudeSdkExecutablePath = (
  candidate: string,
  platform: NodeJS.Platform = process.platform
): string => {
  if (
    platform !== "win32" ||
    !WINDOWS_CLAUDE_SHIM_EXTENSIONS.has(path.extname(candidate).toLowerCase())
  ) {
    return candidate;
  }
  const directory = path.dirname(candidate);
  for (const relative of [
    ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
    ["node_modules", "@anthropic-ai", "claude-code", "cli.js"]
  ]) {
    const target = path.join(directory, ...relative);
    try {
      if (fs.statSync(target).isFile()) return fs.realpathSync(target);
    } catch {
      // Continue through the documented package entry points.
    }
  }
  throw new Error(
    `Claude Code launcher ${candidate} cannot be passed safely to the Agent SDK. Install the native Claude Code executable or use an npm installation with a verifiable package entry.`
  );
};

const claudeProbeInvocation = (
  executablePath: string,
  args: string[]
): { command: string; args: string[] } =>
  nodeCliInvocation(executablePath, args);

export const resolveClaudeCodeExecutable = (
  env: NodeJS.ProcessEnv = process.env,
  options: ClaudeExecutableDiscoveryOptions = {}
): string => {
  const platform = options.platform ?? process.platform;
  const homeDirectory = options.homeDirectory ?? env.HOME ?? os.homedir();
  const isWsl =
    options.isWsl ?? (platform === "linux" && isWslEnvironment(env));
  const configured = env.KOED_CLAUDE_CODE_EXECUTABLE?.trim();
  if (configured && !path.isAbsolute(configured)) {
    throw new Error("KOED_CLAUDE_CODE_EXECUTABLE must be an absolute path.");
  }
  if (configured && isWsl && isWslWindowsMount(configured)) {
    throw new Error(
      "Claude Code for WSL must be installed inside WSL; Windows executables are a separate execution boundary."
    );
  }
  const confirmedExecutable = readConfirmedInstallation(env)?.executablePath;
  const remembered =
    confirmedExecutable && !(isWsl && isWslWindowsMount(confirmedExecutable))
      ? confirmedExecutable
      : undefined;
  const knownLocations =
    platform === "win32"
      ? [
          path.join(homeDirectory, ".local", "bin", "claude.exe"),
          ...(env.LOCALAPPDATA
            ? [
                path.join(
                  env.LOCALAPPDATA,
                  "Programs",
                  "Claude Code",
                  "claude.exe"
                )
              ]
            : [])
        ]
      : platform === "darwin"
        ? [
            path.join(homeDirectory, ".local", "bin", "claude"),
            "/opt/homebrew/bin/claude",
            "/usr/local/bin/claude"
          ]
        : [
            path.join(homeDirectory, ".local", "bin", "claude"),
            "/usr/local/bin/claude"
          ];
  const candidate = configured
    ? configured
    : (remembered ??
      executableOnPath(env, executableNamesFor(platform, env), {
        platform,
        isWsl
      }) ??
      knownLocations.find((location) => {
        if (isWsl && isWslWindowsMount(location)) return false;
        try {
          return fs.statSync(location).isFile();
        } catch {
          return false;
        }
      }));
  if (!candidate) {
    throw new Error(
      "Claude Code was not found. Install and sign in to Claude Code, or set KOED_CLAUDE_CODE_EXECUTABLE to its absolute path."
    );
  }
  let canonical: string;
  try {
    canonical = fs.realpathSync(
      resolveClaudeSdkExecutablePath(candidate, platform)
    );
  } catch {
    throw new Error(`Claude Code executable does not exist: ${candidate}`);
  }
  if (!fs.statSync(canonical).isFile()) {
    throw new Error(`Claude Code executable is not a file: ${canonical}`);
  }
  if (platform !== "win32") {
    try {
      fs.accessSync(canonical, fs.constants.X_OK);
    } catch {
      throw new Error(`Claude Code executable is not executable: ${canonical}`);
    }
  }
  return canonical;
};

export const checkClaudeCodeAvailability = async (
  env: NodeJS.ProcessEnv = process.env,
  options: ClaudeExecutableDiscoveryOptions = {}
): Promise<ClaudeCodeAvailability> => {
  try {
    const executablePath = resolveClaudeCodeExecutable(env, options);
    const probeEnvironment = claudeAgentSdkProcessEnvironment(
      executablePath,
      env,
      "availability-check"
    );
    const versionProbe = claudeProbeInvocation(executablePath, ["--version"]);
    const { stdout: versionOutput } = await execFileAsync(
      versionProbe.command,
      versionProbe.args,
      { env: probeEnvironment, timeout: 10_000 }
    );
    assertClaudeCodeVersionCompatibility(versionOutput);
    rememberConfirmedInstallation(env, executablePath);

    const authProbe = claudeProbeInvocation(executablePath, [
      "auth",
      "status",
      "--json"
    ]);
    let authOutput = "";
    let authProbeSucceeded = false;
    try {
      const result = await execFileAsync(authProbe.command, authProbe.args, {
        env: probeEnvironment,
        timeout: 10_000
      });
      authOutput = result.stdout;
      authProbeSucceeded = true;
    } catch (error) {
      const output = (error as { stdout?: unknown }).stdout;
      authOutput = typeof output === "string" ? output : "";
    }
    let auth: Record<string, unknown> = {};
    try {
      auth = JSON.parse(authOutput) as Record<string, unknown>;
    } catch {
      // A failed auth probe still proves installation, but never execution auth.
    }
    const authenticationState =
      authProbeSucceeded && auth.loggedIn === true
        ? "authenticated"
        : auth.loggedIn === false
          ? "unauthenticated"
          : "unknown";
    const authenticated = authenticationState === "authenticated";
    return {
      available: true,
      executablePath,
      version: versionOutput.trim() || null,
      authenticated,
      authenticationState,
      authMethod: typeof auth.authMethod === "string" ? auth.authMethod : null,
      apiProvider:
        typeof auth.apiProvider === "string" ? auth.apiProvider : null,
      error:
        authenticationState === "unauthenticated"
          ? "Claude Code is not signed in."
          : authenticated
            ? null
            : "Claude Code authentication could not be verified."
    };
  } catch (error) {
    return {
      available: false,
      executablePath: null,
      version: null,
      authenticated: false,
      authenticationState: "unknown",
      authMethod: null,
      apiProvider: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }
};

export const claudeAgentSdkProcessEnvironment = (
  executablePath: string,
  env: NodeJS.ProcessEnv,
  clientName: string
): NodeJS.ProcessEnv => {
  const invocation = nodeCliInvocation(executablePath, []);
  return nodeCliProcessEnvironment(
    invocation,
    claudeAgentSdkEnvironment(env, clientName),
    env
  );
};

export const claudeAgentSdkExecutableOptions = (
  executablePath: string,
  spawnProcess: typeof nodeSpawn = nodeSpawn
): {
  pathToClaudeCodeExecutable: string;
  spawnClaudeCodeProcess?: NonNullable<Options["spawnClaudeCodeProcess"]>;
} => {
  const invocation = nodeCliInvocation(executablePath, []);
  if (invocation.command !== process.execPath || invocation.args.length !== 1) {
    return { pathToClaudeCodeExecutable: invocation.command };
  }
  const [nodeEntry] = invocation.args;
  return {
    pathToClaudeCodeExecutable: nodeEntry!,
    spawnClaudeCodeProcess: ({ args, cwd, env, signal }) =>
      spawnProcess(invocation.command, args, {
        cwd,
        env,
        signal,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      })
  };
};

const claudeResultText = (message: Extract<SDKMessage, { type: "result" }>) => {
  if (message.subtype !== "success" || message.is_error) {
    const detail =
      "errors" in message && Array.isArray(message.errors)
        ? message.errors.join("; ")
        : "Claude Agent SDK execution failed";
    throw new Error(detail);
  }
  if (message.structured_output !== undefined) {
    return JSON.stringify(message.structured_output);
  }
  return message.result;
};

export const claudeSupportedReasoningEfforts = (
  model: Pick<ModelInfo, "supportsEffort" | "supportedEffortLevels">
): string[] | undefined => {
  if (Array.isArray(model.supportedEffortLevels)) {
    return [...model.supportedEffortLevels];
  }
  // supportsEffort === true with no levels array is genuinely ambiguous (the
  // SDK claims support but didn't say which levels); leave that undecided.
  if (model.supportsEffort === true) return undefined;
  // supportsEffort === false, or the SDK simply didn't report either field
  // (e.g. Haiku), both mean the same thing here: no effort override is safe
  // to send. claudeAgentSdkEffort() throws on any value other than "none"
  // for a model with no supported effort levels, so this must never fall
  // through to `undefined` (which the UI/validation read as "no data" rather
  // than "not supported", leaving Save permanently disabled).
  return ["none"];
};

export const claudeAgentSdkEffort = (
  value: string
): "low" | "medium" | "high" | "xhigh" | "max" | undefined => {
  if (value === "none") return undefined;
  if (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  ) {
    return value;
  }
  throw new Error(`Unsupported Claude reasoning effort: ${value}`);
};

type ClaudeSummaryFailure = "sdk_debug_enabled" | "hook_policy_unverified";

export class ClaudeSummaryClientError extends Error {
  constructor(readonly reason: ClaudeSummaryFailure) {
    super(reason);
    this.name = "ClaudeSummaryClientError";
  }
}

function rejectUnverifiedClaudeSummary(): never {
  if (process.env.DEBUG_CLAUDE_AGENT_SDK) {
    throw new ClaudeSummaryClientError("sdk_debug_enabled");
  }
  // SDK 0.3.226 cannot verify effective hooks before CLI startup hooks can run.
  // Safe mode still allows managed hooks; don't start a CLI to probe them.
  throw new ClaudeSummaryClientError("hook_policy_unverified");
}

export const runClaudeAgentSdkTask = async (
  prompt: string,
  config: AiClientRunConfig,
  timeoutMs: number
): Promise<AiClientRunResult> => {
  config.signal?.throwIfAborted();
  if (config.isolatedSummary) rejectUnverifiedClaudeSummary();
  if (currentProcessExecutionBackend()) {
    throw new Error("Controlled Claude Agent SDK execution is not supported");
  }
  const abortController = new AbortController();
  let stream: ReturnType<typeof query> | undefined;
  const abort = () => {
    abortController.abort();
    stream?.close();
  };
  config.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  const providerEvents: SDKMessage[] = [];
  let resultMessage: Extract<SDKMessage, { type: "result" }> | undefined;
  let sessionId: string | undefined;
  try {
    const effort = claudeAgentSdkEffort(config.reasoningEffort);
    const env = claudeAgentSdkProcessEnvironment(
      config.executablePath,
      config.env,
      config.clientName
    );
    stream = query({
      prompt,
      options: {
        abortController,
        cwd: config.cwd,
        env,
        ...claudeAgentSdkExecutableOptions(config.executablePath),
        model: config.model,
        ...(effort ? { effort } : {}),
        thinking: { type: "disabled" },
        systemPrompt: [
          config.systemPrompt,
          config.developerInstructions ??
            koedAiClientWorkerDeveloperInstructions
        ],
        outputFormat: config.outputSchema
          ? { type: "json_schema", schema: config.outputSchema }
          : undefined,
        tools: [],
        allowedTools: [],
        permissionMode: "dontAsk",
        strictMcpConfig: true,
        settingSources: [],
        persistSession: false,
        maxTurns: 1,
        includePartialMessages: Boolean(config.onProgress),
        forwardSubagentText: false
      }
    });
    for await (const message of stream) {
      providerEvents.push(message);
      if (message.type !== "system") {
        config.onProgress?.("Claude provider activity");
      }
      if ("session_id" in message && typeof message.session_id === "string") {
        sessionId = message.session_id;
      }
      if (message.type === "result") {
        resultMessage = message;
      }
    }
    abortController.signal.throwIfAborted();
  } catch (error) {
    config.signal?.throwIfAborted();
    if (abortController.signal.aborted) {
      throw new Error(`Claude Agent SDK timed out after ${timeoutMs}ms`, {
        cause: error
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    config.signal?.removeEventListener("abort", abort);
  }
  config.signal?.throwIfAborted();
  if (!resultMessage) {
    throw new Error("Claude Agent SDK completed without a result message");
  }
  const model = Object.keys(resultMessage.modelUsage ?? {})[0] ?? config.model;
  return {
    text: claudeResultText(resultMessage),
    model,
    tokenUsage: claudeAgentSdkTokenUsage(resultMessage),
    threadId: sessionId,
    providerEvents
  };
};

export const listClaudeAgentSdkModels = async (
  env: NodeJS.ProcessEnv = process.env,
  queryFactory: typeof query = query
): Promise<ModelInfo[]> => {
  const executablePath = resolveClaudeCodeExecutable(env);
  const abortController = new AbortController();
  async function* idlePrompt(): AsyncGenerator<never> {
    yield* [] as never[];
    await new Promise<void>((resolve) => {
      abortController.signal.addEventListener("abort", () => resolve(), {
        once: true
      });
    });
  }
  const stream = queryFactory({
    prompt: idlePrompt(),
    options: {
      abortController,
      env: claudeAgentSdkProcessEnvironment(
        executablePath,
        env,
        "model-discovery"
      ),
      ...claudeAgentSdkExecutableOptions(executablePath),
      tools: [],
      allowedTools: [],
      permissionMode: "dontAsk",
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false
    }
  });
  try {
    return await stream.supportedModels();
  } finally {
    stream.close();
    abortController.abort();
  }
};

const installationIdentityHash = (executablePath: string): string => {
  try {
    const canonical = fs.realpathSync(executablePath);
    const stat = fs.statSync(canonical);
    return createHash("sha256")
      .update(
        JSON.stringify({
          canonical,
          device: stat.dev,
          inode: stat.ino,
          size: stat.size,
          modifiedMs: stat.mtimeMs
        })
      )
      .digest("hex");
  } catch {
    return createHash("sha256").update(executablePath).digest("hex");
  }
};

const managedCapabilityIds: Set<string> = new Set([
  aiClientCapabilityIds.managedConversationStart,
  aiClientCapabilityIds.managedConversationResume,
  aiClientCapabilityIds.managedConversationSend,
  aiClientCapabilityIds.managedConversationCancel,
  aiClientCapabilityIds.approvals,
  aiClientCapabilityIds.streaming,
  aiClientCapabilityIds.sessionIdentity,
  aiClientCapabilityIds.handoff,
  aiClientCapabilityIds.fork
]);

const implementedManagedCapabilityIds: Set<string> = new Set([
  aiClientCapabilityIds.managedConversationStart,
  aiClientCapabilityIds.managedConversationResume,
  aiClientCapabilityIds.managedConversationSend,
  aiClientCapabilityIds.managedConversationCancel,
  aiClientCapabilityIds.approvals,
  aiClientCapabilityIds.streaming,
  aiClientCapabilityIds.sessionIdentity,
  aiClientCapabilityIds.handoff,
  aiClientCapabilityIds.fork
]);

const supportedCapabilityIds = (): Set<string> => {
  return new Set(
    Object.values(aiClientCapabilityIds).filter(
      (id) =>
        !managedCapabilityIds.has(id) || implementedManagedCapabilityIds.has(id)
    )
  );
};

const capabilitySupportFor = (
  id: (typeof aiClientCapabilityIds)[keyof typeof aiClientCapabilityIds],
  driver: AiClientProvider
): AiClientCapabilityDescriptor["support"] => {
  if (driver === "antigravity" || driver === "grok-build") {
    return new Set<string>([
      aiClientCapabilityIds.setup,
      aiClientCapabilityIds.check,
      aiClientCapabilityIds.repair,
      aiClientCapabilityIds.remove,
      aiClientCapabilityIds.automaticCapture,
      aiClientCapabilityIds.mcpRecall,
      aiClientCapabilityIds.localSynthesis,
      aiClientCapabilityIds.durableMemoryAnswer
    ]).has(id)
      ? "supported"
      : "unsupported";
  }
  if (id === aiClientCapabilityIds.hostTaskNotifications) {
    return driver === "claude" ? "unsupported" : "requires_bridge";
  }
  if (id === aiClientCapabilityIds.modelContinuationDuringTool) {
    return driver === "claude" ? "unsupported" : "requires_bridge";
  }
  return supportedCapabilityIds().has(id) ? "supported" : "unsupported";
};

const capability = (
  id: (typeof aiClientCapabilityIds)[keyof typeof aiClientCapabilityIds],
  driver: AiClientProvider,
  synthesisReady: boolean,
  slashCommandDiscoveryReady: boolean,
  recoveryAction?: AiClientRecoveryActionId
): AiClientCapabilityDescriptor => {
  const support = capabilitySupportFor(id, driver);
  const slashCommandDiscoveryReadiness = slashCommandDiscoveryReady
    ? "ready"
    : "not_ready";
  const readiness =
    support !== "supported"
      ? "not_ready"
      : id === aiClientCapabilityIds.localSynthesis ||
          id === aiClientCapabilityIds.durableMemoryAnswer
        ? synthesisReady
          ? "ready"
          : "not_ready"
        : id === aiClientCapabilityIds.slashCommandDiscovery
          ? slashCommandDiscoveryReadiness
          : managedCapabilityIds.has(id)
            ? implementedManagedCapabilityIds.has(id)
              ? "ready"
              : "not_ready"
            : "unknown";
  return {
    id,
    support,
    readiness,
    diagnostics: [],
    ...(recoveryAction
      ? {
          recoveryAction: {
            id: recoveryAction,
            label: `${recoveryAction[0]!.toUpperCase()}${recoveryAction.slice(1)} AI Client`,
            available: true
          }
        }
      : {})
  };
};

const capabilitiesFor = (
  driver: AiClientProvider,
  synthesisReady: boolean,
  slashCommandDiscoveryReady: boolean
): AiClientCapabilityDescriptor[] =>
  Object.values(aiClientCapabilityIds).map((id) =>
    capability(
      id,
      driver,
      synthesisReady,
      slashCommandDiscoveryReady,
      id === aiClientCapabilityIds.setup ||
        id === aiClientCapabilityIds.check ||
        id === aiClientCapabilityIds.repair ||
        id === aiClientCapabilityIds.remove
        ? id
        : undefined
    )
  );

const normalizedModelCapability = (input: {
  id: string;
  provider: string;
  model?: string;
  displayName?: string;
  supportedReasoningEfforts?: string[];
}): AiClientModelCapability => {
  const model = input.model?.trim() || input.id.trim();
  const fullId = input.id.includes("/")
    ? input.id.trim()
    : `${input.provider}/${model}`;
  return {
    id: input.id,
    provider: input.provider,
    model,
    fullId,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    provenance: "reported",
    ...(input.supportedReasoningEfforts
      ? { supportedReasoningEfforts: input.supportedReasoningEfforts }
      : {})
  };
};

export const aiClientDiscoveryError = (
  input: AiClientDriverDiscoveryInput,
  driver: AiClientProvider,
  error: unknown,
  models: AiClientModelCapability[] = []
): AiClientDriverDiscovery => {
  const message = error instanceof Error ? error.message : String(error);
  const authenticationState = /auth|sign in|logged in|credential/i.test(message)
    ? "unauthenticated"
    : "unknown";
  const diagnostics: AiClientDiagnostic[] = sanitizeAiClientDiagnostics([
    { code: "discovery_failed", message, severity: "error" }
  ]);
  return {
    installationIdentityHash: installationIdentityHash(
      input.executablePath ?? input.instanceId
    ),
    clientVersion: null,
    authenticationState,
    healthState: "unavailable",
    models,
    capabilities: capabilitiesFor(driver, false, false).map((item) => ({
      ...item,
      diagnostics,
      readiness:
        item.support === "supported" &&
        authenticationState === "unauthenticated"
          ? "unauthenticated"
          : "unavailable"
    })),
    diagnostics
  };
};

const codexDriver: AiClientDriver = {
  id: "codex",
  displayName: "Codex",
  runJsonTask(prompt, config, timeoutMs) {
    return runCodexAppServerJsonTask(
      prompt,
      {
        appServerBinary: config.executablePath,
        signal: config.signal,
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        cwd: config.cwd,
        env: config.env,
        clientName: config.clientName,
        baseInstructions: config.systemPrompt,
        developerInstructions:
          config.developerInstructions ??
          koedAiClientWorkerDeveloperInstructions,
        onProviderActivity: config.onProgress
      },
      timeoutMs
    );
  },
  async discover(input) {
    try {
      const executablePath =
        input.executablePath ?? resolveCodexAppServerBinary(input.environment);
      const cwd = input.cwd ?? process.cwd();
      const model = input.environment.MEMORY_CODEX_MODEL ?? "gpt-5.6-luna";
      const clientVersion = await probeCodexVersion(
        executablePath,
        input.environment
      );
      const { models, authenticationState } = await inspectCodexAppServer(
        {
          appServerBinary: executablePath,
          model,
          cwd,
          env: input.environment,
          clientName: "koed-capability-discovery",
          includeHidden: true
        },
        10_000
      );
      const normalized = models.map((candidate: CodexAppServerModelOption) =>
        normalizedModelCapability({
          id: candidate.id,
          provider: "openai",
          model: candidate.model,
          displayName: candidate.label,
          supportedReasoningEfforts: candidate.supportedReasoningEfforts.map(
            (effort) => effort.reasoningEffort
          )
        })
      );
      if (normalized.length === 0) {
        return aiClientDiscoveryError(
          { ...input, executablePath },
          "codex",
          new Error("Codex reported no models")
        );
      }
      return {
        installationIdentityHash: installationIdentityHash(executablePath),
        clientVersion,
        authenticationState,
        healthState: "healthy",
        models: normalized,
        capabilities: capabilitiesFor(
          "codex",
          authenticationState === "authenticated",
          true
        ),
        diagnostics: []
      };
    } catch (error) {
      return aiClientDiscoveryError(input, "codex", error);
    }
  }
};

const claudeAuthenticationUnavailableDiscovery = (
  input: AiClientDriverDiscoveryInput,
  availability: ClaudeCodeAvailability
): AiClientDriverDiscovery => {
  const unauthenticated =
    availability.authenticationState === "unauthenticated";
  const message = unauthenticated
    ? "Claude Code sign-in is required for Recall, Local Synthesis, and Managed Conversations."
    : "Claude Code authentication could not be verified; execution remains unavailable.";
  const diagnostics: AiClientDiagnostic[] = [
    {
      code: unauthenticated
        ? "authentication_required"
        : "authentication_probe_failed",
      message,
      severity: "warning"
    }
  ];
  return {
    installationIdentityHash: installationIdentityHash(
      availability.executablePath ?? input.executablePath ?? input.instanceId
    ),
    clientVersion: availability.version,
    authenticationState: availability.authenticationState,
    healthState: "unavailable",
    models: [],
    capabilities: capabilitiesFor("claude", false, false).map((descriptor) => ({
      ...descriptor,
      diagnostics,
      ...(descriptor.id === aiClientCapabilityIds.automaticCapture
        ? { readiness: "unknown" as const }
        : descriptor.id === aiClientCapabilityIds.mcpRecall ||
            descriptor.id === aiClientCapabilityIds.localSynthesis ||
            managedCapabilityIds.has(descriptor.id)
          ? {
              readiness: unauthenticated
                ? ("unauthenticated" as const)
                : ("unavailable" as const)
            }
          : {})
    })),
    diagnostics
  };
};

// The SDK often puts the model version in its description and a context size in its label.
function claudeModelLabel(model: ModelInfo): string {
  const version = /^([A-Za-z]+) \d+(?:\.\d+)*(?=\s|$)/.exec(
    model.description ?? ""
  );
  const family = version?.[1];
  if (!family) return model.displayName;
  if (
    model.displayName !== family &&
    !model.displayName.startsWith(family + " (")
  ) {
    return model.displayName;
  }
  return version[0] + model.displayName.slice(family.length);
}

const claudeDriver: AiClientDriver = {
  id: "claude",
  displayName: "Claude Code",
  runJsonTask: runClaudeAgentSdkTask,
  async discover(input) {
    try {
      const availability = await checkClaudeCodeAvailability(input.environment);
      if (!availability.available || !availability.executablePath) {
        return aiClientDiscoveryError(
          {
            ...input,
            executablePath: availability.executablePath ?? input.executablePath
          },
          "claude",
          new Error(availability.error ?? "Claude Code is unavailable")
        );
      }
      if (!availability.authenticated) {
        return claudeAuthenticationUnavailableDiscovery(input, availability);
      }
      const models = await listClaudeAgentSdkModels(input.environment);
      const normalized = models.map((model) =>
        normalizedModelCapability({
          id: model.value,
          provider: "anthropic",
          model: model.value,
          displayName: claudeModelLabel(model),
          supportedReasoningEfforts: claudeSupportedReasoningEfforts(model)
        })
      );
      return {
        installationIdentityHash: installationIdentityHash(
          availability.executablePath
        ),
        clientVersion: availability.version,
        authenticationState: "authenticated",
        healthState: "healthy",
        models: normalized,
        capabilities: capabilitiesFor("claude", true, true),
        diagnostics: []
      };
    } catch (error) {
      return aiClientDiscoveryError(input, "claude", error);
    }
  }
};

const piAuthenticationUnavailableDiscovery = (
  input: AiClientDriverDiscoveryInput,
  availability: Awaited<ReturnType<typeof checkPiAvailability>>
): AiClientDriverDiscovery => {
  const unauthenticated =
    availability.authenticationState === "unauthenticated";
  const message = unauthenticated
    ? "Pi model authentication is required for Recall and Local Synthesis."
    : "Pi model authentication could not be verified; execution remains unavailable.";
  const diagnostics: AiClientDiagnostic[] = [
    {
      code: unauthenticated
        ? "authentication_required"
        : "authentication_probe_failed",
      message,
      severity: "warning"
    }
  ];
  return {
    installationIdentityHash: installationIdentityHash(
      availability.executablePath ?? input.executablePath ?? input.instanceId
    ),
    clientVersion: availability.version,
    authenticationState: availability.authenticationState,
    healthState: "unavailable",
    models: [],
    capabilities: capabilitiesFor("pi", false, false).map((descriptor) => ({
      ...descriptor,
      diagnostics,
      ...(descriptor.id === aiClientCapabilityIds.automaticCapture
        ? { readiness: "unknown" as const }
        : descriptor.id === aiClientCapabilityIds.mcpRecall ||
            descriptor.id === aiClientCapabilityIds.localSynthesis
          ? {
              readiness: unauthenticated
                ? ("unauthenticated" as const)
                : ("unavailable" as const)
            }
          : {})
    })),
    diagnostics
  };
};

const piDriver: AiClientDriver = {
  id: "pi",
  displayName: "Pi",
  runJsonTask: runPiRpcTask,
  async discover(input) {
    try {
      const availability = await checkPiAvailability(input.environment);
      if (!availability.executablePath || !availability.available) {
        return aiClientDiscoveryError(
          {
            ...input,
            executablePath: availability.executablePath ?? input.executablePath
          },
          "pi",
          new Error(availability.error ?? "Pi is unavailable")
        );
      }
      if (!availability.authenticated) {
        return piAuthenticationUnavailableDiscovery(input, availability);
      }
      const models = availability.models.map((model) =>
        normalizedModelCapability({
          id: model.id,
          provider: model.provider,
          model: model.model,
          displayName: model.model,
          supportedReasoningEfforts: model.supportedReasoningEfforts
        })
      );
      const diagnostics: AiClientDiagnostic[] = availability.error
        ? [
            {
              code: "model_discovery_partial",
              message: availability.error,
              severity: "warning"
            }
          ]
        : [];
      return {
        installationIdentityHash: installationIdentityHash(
          availability.executablePath
        ),
        clientVersion: availability.version,
        authenticationState: "authenticated",
        healthState: "healthy",
        models,
        capabilities: capabilitiesFor("pi", true, true).map((descriptor) => ({
          ...descriptor,
          diagnostics
        })),
        diagnostics
      };
    } catch (error) {
      return aiClientDiscoveryError(input, "pi", error);
    }
  }
};

const antigravityDriver: AiClientDriver = {
  id: "antigravity",
  displayName: "Antigravity",
  async runJsonTask(prompt, config, timeoutMs) {
    if (
      !config.outputSchema ||
      Boolean(config.dynamicTools?.length) !==
        Boolean(config.dynamicToolHandler)
    )
      throw new Error(
        "Antigravity Memory Models require structured output and paired tool definitions and handler."
      );
    const connection = resolveAntigravityMemoryConnection(
      config.env,
      config.aiClientInstanceId
    );
    const result = await runAntigravityMemoryTask({
      ...connection,
      verifyProfile: () => {
        const active = resolveAntigravityMemoryConnection(
          config.env,
          config.aiClientInstanceId
        );
        if (
          active.home !== connection.home ||
          active.executablePath !== connection.executablePath ||
          active.isolated !== connection.isolated
        )
          throw new Error("antigravity_memory_connection_changed");
      },
      model: config.model,
      instructions: [config.systemPrompt, config.developerInstructions]
        .filter(Boolean)
        .join("\n\n"),
      schema: config.outputSchema,
      prompt,
      env: config.env,
      signal: config.signal,
      timeoutMs,
      ...(config.dynamicTools?.length && config.dynamicToolHandler
        ? {
            tools: {
              specs: config.dynamicTools,
              invoke: config.dynamicToolHandler
            }
          }
        : {})
    });
    try {
      config.validateOutput?.(JSON.parse(result.text));
    } catch (error) {
      throw new AiClientUsageError(error, result);
    }
    return { ...result, modelProvider: "google" };
  },
  async discover(input) {
    try {
      if (input.instanceId !== "antigravity.default")
        throw new Error(
          "Only the connected Antigravity CLI profile is supported."
        );
      const {
        executablePath,
        clientVersion,
        isolated,
        models,
        synthesisReady,
        privateProfileSignInRequired
      } = await discoverAntigravityMemoryModels(input.environment);
      const profileDiagnostic = privateProfileSignInRequired
        ? {
            code: "antigravity_private_profile_sign_in_required",
            message: "Sign in to the private Antigravity Memory Model profile."
          }
        : isolated
          ? {
              code: "antigravity_profile_customized",
              message:
                "Antigravity synthesis requires a clean signed-in CLI profile."
            }
          : {
              code: "antigravity_private_profile_required",
              message:
                "Set up a private Antigravity Memory Model profile first."
            };
      return {
        installationIdentityHash: installationIdentityHash(executablePath),
        clientVersion: clientVersion ?? null,
        authenticationState: privateProfileSignInRequired
          ? "unauthenticated"
          : "authenticated",
        healthState: "healthy",
        models: [...models].map(([id, displayName]) => ({
          ...normalizedModelCapability({ id, provider: "google", displayName }),
          fullId: id,
          supportedReasoningEfforts: ["none"]
        })),
        capabilities: capabilitiesFor("antigravity", synthesisReady, false).map(
          (descriptor) =>
            synthesisReady ||
            (descriptor.id !== aiClientCapabilityIds.localSynthesis &&
              descriptor.id !== aiClientCapabilityIds.durableMemoryAnswer)
              ? descriptor
              : {
                  ...descriptor,
                  diagnostics: [
                    {
                      ...profileDiagnostic,
                      severity: "warning"
                    }
                  ]
                }
        ),
        diagnostics: []
      };
    } catch (error) {
      return aiClientDiscoveryError(input, "antigravity", error);
    }
  }
};

const grokBuildDriver: AiClientDriver = {
  id: "grok-build",
  displayName: "Grok Build",
  runJsonTask: runGrokBuildMemoryTask,
  async discover(input) {
    try {
      const { executablePath, version, models } = await discoverGrokBuildModels(
        input.environment,
        input.instanceId
      );
      return {
        installationIdentityHash: installationIdentityHash(executablePath),
        clientVersion: version,
        authenticationState: "authenticated",
        healthState: "healthy",
        models: [...models].map(([id, efforts]) => ({
          ...normalizedModelCapability({
            id,
            provider: "xai",
            displayName: id
          }),
          fullId: id,
          supportedReasoningEfforts: ["none", ...efforts]
        })),
        capabilities: capabilitiesFor("grok-build", true, false),
        diagnostics: []
      };
    } catch (error) {
      return aiClientDiscoveryError(input, "grok-build", error);
    }
  }
};

export const aiClientDriverRegistry = new Map<AiClientProvider, AiClientDriver>(
  [codexDriver, claudeDriver, piDriver, antigravityDriver, grokBuildDriver].map(
    (driver) => [driver.id, driver]
  )
);

export const aiClientDriverFor = (driverId: string): AiClientDriver => {
  const driver = aiClientDriverRegistry.get(driverId as AiClientProvider);
  if (!driver) {
    throw new Error(
      `AI Client driver "${driverId}" is not available in this Koed build.`
    );
  }
  return driver;
};

export { checkPiAvailability, listPiModels, resolvePiExecutable };

export const aiClientTaskDriverFor = (driverId: string): AiClientTaskDriver =>
  aiClientDriverFor(driverId);

async function runIsolatedSummary(
  driver: AiClientTaskDriver,
  prompt: string,
  config: AiClientRunConfig,
  timeoutMs: number
): Promise<AiClientRunResult> {
  if (config.dynamicTools?.length || config.dynamicToolHandler) {
    throw new Error("Isolated summaries do not accept action tools");
  }
  if (config.provider === "claude") rejectUnverifiedClaudeSummary();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-isolated-summary-"));
  try {
    const cwd = path.join(root, "work");
    fs.mkdirSync(cwd, { mode: 0o700 });
    if (config.provider === "codex") {
      if (!config.outputSchema)
        throw new Error("Codex summary requires an output schema");
      return await runCodexSummary(
        prompt,
        {
          ...config,
          appServerBinary: config.executablePath,
          baseInstructions: config.systemPrompt,
          outputSchema: config.outputSchema,
          onProviderActivity: config.onProgress,
          cwd
        },
        timeoutMs
      );
    }
    return await driver.runJsonTask(prompt, { ...config, cwd }, timeoutMs);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export const runAiClientJsonTask = async (
  prompt: string,
  config: AiClientRunConfig,
  timeoutMs: number
): Promise<AiClientRunResult> => {
  const driver = aiClientTaskDriverFor(config.provider);
  config.signal?.throwIfAborted();
  const result = config.isolatedSummary
    ? await runIsolatedSummary(driver, prompt, config, timeoutMs)
    : await driver.runJsonTask(prompt, config, timeoutMs);
  config.signal?.throwIfAborted();
  return {
    ...result,
    ...aiClientExecutionIdentity(
      config.provider,
      config.aiClientInstanceId ?? `${config.provider}.default`,
      {
        provider: result.modelProvider ?? config.modelProvider,
        id: result.model
      }
    ),
    modelProvider: result.modelProvider ?? config.modelProvider
  };
};
