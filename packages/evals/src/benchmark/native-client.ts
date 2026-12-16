import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeAgentSdkEnvironment } from "@koed-labs/mcp-server/claude-agent-sdk-environment";
import { benchmarkNativeProcessEnvironment } from "@koed-labs/mcp-server/process-execution";
import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";
import {
  parseSubscriptionQuotaEvent,
  emitSubscriptionQuotaEvidence,
  type SubscriptionQuotaSignal
} from "./subscription-quota.js";

const terminationGraceMs = 250;
const activeCommands = new Set<(signal: NodeJS.Signals) => void>();
let cancellationTimer: ReturnType<typeof setTimeout> | undefined;

function forwardCancellation(signal: NodeJS.Signals): void {
  const otherHandlers = process.listenerCount(signal) > 1;
  for (const stop of activeCommands) stop(signal);
  if (cancellationTimer) return;
  cancellationTimer = setTimeout(() => {
    for (const stop of activeCommands) stop("SIGKILL");
    cancellationTimer = undefined;
    // Preserve the default signal exit, without invoking other owners' handlers twice.
    if (!otherHandlers) {
      process.removeListener("SIGINT", forwardCancellation);
      process.removeListener("SIGTERM", forwardCancellation);
      process.kill(process.pid, signal);
    }
  }, terminationGraceMs + 25);
}

function registerCommand(stop: (signal: NodeJS.Signals) => void): () => void {
  if (activeCommands.size === 0) {
    process.on("SIGINT", forwardCancellation);
    process.on("SIGTERM", forwardCancellation);
  }
  activeCommands.add(stop);
  return () => {
    activeCommands.delete(stop);
    if (activeCommands.size === 0) {
      process.removeListener("SIGINT", forwardCancellation);
      process.removeListener("SIGTERM", forwardCancellation);
    }
  };
}

export type NativeHarness = "codex" | "claude";

/** Policy selection is not evidence of container isolation or grant custody. */
export function benchmarkNativeClientEnvironment(
  harness: NativeHarness,
  environment: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const policy =
    environment.KOED_BENCHMARK_CONTAINER_POLICY ??
    process.env.KOED_BENCHMARK_CONTAINER_POLICY;
  if (policy === undefined) return environment;
  const result: NodeJS.ProcessEnv = {
    ...benchmarkNativeProcessEnvironment(environment, policy),
    KOED_BENCHMARK_CONTAINER_POLICY: policy
  };
  const names = [
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    ...(harness === "codex"
      ? ["CODEX_CONFIG_PATH", "KOED_BENCHMARK_CODEX_AUTHORITY"]
      : [
          "CLAUDE_CONFIG_DIR",
          "CLAUDE_SECURESTORAGE_CONFIG_DIR",
          "CLAUDE_CODE_OAUTH_TOKEN"
        ])
  ];
  for (const name of names)
    if (environment[name] !== undefined) result[name] = environment[name];
  if (harness === "claude") {
    delete result.CODEX_HOME;
    Object.assign(result, {
      CLAUDE_AGENT_SDK_CLIENT_APP: "koed/benchmark-native-client",
      CLAUDE_SECURESTORAGE_CONFIG_DIR:
        environment.CLAUDE_SECURESTORAGE_CONFIG_DIR ??
        environment.CLAUDE_CONFIG_DIR ??
        "",
      MCP_SDK_GENERATION: "v2",
      MCP_PROTOCOL_NEGOTIATION: "auto",
      CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: "1"
    });
  }
  return result;
}

export function nativeClaudeEnvironment(
  environment = process.env
): NodeJS.ProcessEnv {
  if (
    (environment.KOED_BENCHMARK_CONTAINER_POLICY ??
      process.env.KOED_BENCHMARK_CONTAINER_POLICY) !== undefined
  )
    return benchmarkNativeClientEnvironment("claude", environment);
  return {
    ...claudeAgentSdkEnvironment(environment, "benchmark-native-client"),
    MCP_SDK_GENERATION: "v2",
    MCP_PROTOCOL_NEGOTIATION: "auto",
    CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: "1"
  };
}

export function claudeInstructionCondition(environment = process.env) {
  const configHome =
    environment.CLAUDE_CONFIG_DIR ??
    path.join(environment.HOME ?? os.homedir(), ".claude");
  let present: boolean | null = null;
  let sha256: string | null = null;
  let status: "present" | "absent" | "unavailable" = "unavailable";
  try {
    const content = readFileSync(path.join(configHome, "CLAUDE.md"));
    present = true;
    sha256 = createHash("sha256").update(content).digest("hex");
    status = "present";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      present = false;
      status = "absent";
    }
  }
  return {
    potentialGlobalClaudeMd: { present, sha256, status },
    observationScope: "global_claude_md_only_not_exhaustive",
    limitation:
      "Native subscription authentication is preserved. Personal CLAUDE.md, imported rules or other native instruction sources may remain; presence and hash do not establish whether the native client loaded them."
  };
}

export function nativeHarness(value: string): NativeHarness {
  if (value !== "codex" && value !== "claude")
    throw new Error(`Unsupported native harness: ${value}`);
  return value;
}

export function inspectNativeClient(
  harness: NativeHarness,
  binary: string,
  reasoningEffort?: string
) {
  const env = benchmarkNativeClientEnvironment(harness);
  const version = spawnSync(binary, ["--version"], { encoding: "utf8", env });
  if (version.error || version.status !== 0 || !version.stdout.trim())
    throw new Error(`Could not determine ${harness} native harness version`);
  if (reasoningEffort && harness === "claude") {
    const help = spawnSync(binary, ["--help"], { encoding: "utf8", env });
    const levels = help.stdout
      .match(/--effort\s+<level>[\s\S]*?\(([^)]+)\)/)?.[1]
      ?.split(",")
      .map((level) => level.trim());
    if (help.status !== 0 || !levels?.includes(reasoningEffort))
      throw new Error(
        `Native Claude does not advertise effort ${reasoningEffort}`
      );
  }
  return {
    harness,
    binary,
    harnessVersion: version.stdout.trim(),
    requestedReasoningEffort: reasoningEffort ?? null,
    configurationIsolation:
      harness === "claude"
        ? "explicit_settings_mcp_hooks_skills_with_native_subscription_auth"
        : "ignore_user_config",
    ...(harness === "claude"
      ? {
          authentication:
            "operator_local_subscription_native_credential_custody",
          instructionCondition: claudeInstructionCondition()
        }
      : {}),
    effortVerification: "requested_native_flag_not_observed_model_reasoning"
  };
}

export function claudeFixtureArguments(options: {
  model: string;
  reasoningEffort?: string;
  serverName: string;
  serverPath: string;
  serverEnvironment: Record<string, string>;
  allowedTools: string[];
  prompt: string;
  systemGuidance?: string;
}): string[] {
  return [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({
      mcpServers: {
        [options.serverName]: {
          type: "stdio",
          command: process.execPath,
          args: [options.serverPath],
          alwaysLoad: true,
          env: options.serverEnvironment
        }
      }
    }),
    "--tools",
    "Read",
    "--allowedTools",
    [
      "Read",
      ...options.allowedTools.map(
        (tool) => `mcp__${options.serverName}__${tool}`
      )
    ].join(","),
    "--disable-slash-commands",
    "--settings",
    JSON.stringify({ disableAllHooks: true }),
    "--model",
    options.model,
    ...(options.systemGuidance
      ? ["--append-system-prompt", options.systemGuidance]
      : []),
    ...(options.reasoningEffort ? ["--effort", options.reasoningEffort] : []),
    options.prompt
  ];
}

export function parseClaudeOutput(stdout: string): {
  finalResponse: string;
  observedModel: string | null;
  error: string | null;
} {
  let finalResponse = "";
  let observedModel: string | null = null;
  let error: string | null = null;
  let completed = false;
  for (const line of stdout.split("\n").filter(Boolean)) {
    const event = JSON.parse(line) as {
      type?: string;
      subtype?: string;
      model?: string;
      result?: string;
      is_error?: boolean;
      errors?: string[];
    };
    if (event.type === "system" && event.subtype === "init")
      observedModel = event.model ?? null;
    if (event.type === "result") {
      completed = true;
      finalResponse = event.result ?? "";
      if (event.is_error)
        error =
          event.errors?.join("\n") ||
          event.result ||
          "Claude returned an error result";
    }
  }
  if (!completed) error = "Native Claude emitted no terminal result event";
  return { finalResponse, observedModel, error };
}

export function nativeEventTrace(
  stdout: string,
  harness?: NativeHarness,
  environment: NodeJS.ProcessEnv = process.env
) {
  const events: Record<string, unknown>[] = [];
  const usage: unknown[] = [];
  let observedModel: string | null = null;
  let retainedBytes = 0;
  let truncated = false;
  let invalidJsonLines = 0;
  let terminalUsage: unknown = null;
  const quotaSignals: SubscriptionQuotaSignal[] = [];
  const errorText = (value: unknown): string | undefined => {
    if (value && typeof value === "object" && !Array.isArray(value))
      value = (value as Record<string, unknown>).message;
    if (typeof value !== "string") return undefined;
    // Redact before bounding so truncation cannot retain a partial credential.
    const redacted = redactKnownExecutionCredentials(value, environment).value;
    // eslint-disable-next-line no-control-regex -- Native errors are untrusted terminal input.
    const safe = redacted.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");
    if (safe.length > 2_000) truncated = true;
    return safe.slice(0, 2_000);
  };
  for (const line of stdout.split("\n").filter(Boolean)) {
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        continue;
      event = parsed as Record<string, unknown>;
    } catch {
      invalidJsonLines++;
      continue;
    }
    const provider =
      harness ??
      (["rate_limit_event", "result", "assistant", "system"].includes(
        String(event.type)
      )
        ? "claude"
        : "codex");
    quotaSignals.push(...parseSubscriptionQuotaEvent(provider, event));
    if (typeof event.model === "string") observedModel = event.model;
    // Keep native diagnostics, never arbitrary system prompts or tool result bodies.
    const diagnostic = Object.fromEntries(
      ["type", "subtype", "model", "is_error"]
        .filter((key) => key in event)
        .map((key) => [key, event[key]])
    );
    if (Array.isArray(event.errors)) {
      if (event.errors.length > 10) truncated = true;
      diagnostic.errors = event.errors
        .slice(0, 10)
        .map(errorText)
        .filter((value) => value !== undefined);
    }
    const error = errorText(event.error);
    if (error !== undefined) diagnostic.error = error;
    if (event.type === "error" || event.is_error === true) {
      const message = errorText(event.message ?? event.result);
      if (message !== undefined) diagnostic.message = message;
    }
    if (event.item && typeof event.item === "object") {
      const item = event.item as Record<string, unknown>;
      diagnostic.item = Object.fromEntries(
        ["id", "type", "status", "server", "tool", "arguments"]
          .filter((key) => key in item)
          .map((key) => [key, item[key]])
      );
      const itemDiagnostic = diagnostic.item as Record<string, unknown>;
      const itemError = errorText(item.error);
      if (itemError !== undefined) itemDiagnostic.error = itemError;
      if (item.type === "error") {
        const message = errorText(item.message ?? item.text);
        if (message !== undefined) itemDiagnostic.message = message;
      }
    }
    if (event.message && typeof event.message === "object") {
      const message = event.message as Record<string, unknown>;
      if (typeof message.model === "string") observedModel = message.model;
      if (Array.isArray(message.content))
        diagnostic.contentBlockTypes = message.content.map((block: unknown) =>
          block && typeof block === "object"
            ? (block as Record<string, unknown>).type
            : null
        );
      if (message.usage) diagnostic.usage = message.usage;
    }
    if (event.usage) diagnostic.usage = event.usage;
    if (event.modelUsage) diagnostic.modelUsage = event.modelUsage;
    if (
      (event.type === "result" || event.type === "turn.completed") &&
      (diagnostic.usage || diagnostic.modelUsage)
    ) {
      const candidate = {
        usage: diagnostic.usage,
        modelUsage: diagnostic.modelUsage
      };
      if (Buffer.byteLength(JSON.stringify(candidate)) <= 8_000)
        terminalUsage = candidate;
      else truncated = true;
    }
    const safeDiagnostic = redactKnownExecutionCredentials(
      diagnostic,
      environment
    ).value;
    const serialized = JSON.stringify(safeDiagnostic);
    const bytes = Buffer.byteLength(serialized);
    if (
      events.length >= 100 ||
      bytes > 8_000 ||
      retainedBytes + bytes > 64_000
    ) {
      truncated = true;
      continue;
    }
    retainedBytes += bytes;
    events.push(safeDiagnostic);
    if (safeDiagnostic.usage) usage.push(safeDiagnostic.usage);
    if (safeDiagnostic.modelUsage) usage.push(safeDiagnostic.modelUsage);
  }
  return {
    events,
    quotaSignals,
    usage,
    terminalUsage,
    observedModel,
    truncated,
    retainedBytes,
    invalidJsonLines,
    scope: "native_event_metadata_no_system_instructions_or_tool_result_bodies"
  };
}

export function runNativeCommand(
  binary: string,
  argv: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    harness?: NativeHarness;
  }
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  quotaSignals?: SubscriptionQuotaSignal[];
}> {
  return new Promise((resolve, reject) => {
    const environment = options.env ?? process.env;
    const policy =
      environment.KOED_BENCHMARK_CONTAINER_POLICY ??
      process.env.KOED_BENCHMARK_CONTAINER_POLICY;
    if (policy !== undefined && !options.harness) {
      reject(
        new Error("Controlled native commands require an explicit harness")
      );
      return;
    }
    const child = spawn(binary, argv, {
      cwd: options.cwd,
      env: options.harness
        ? benchmarkNativeClientEnvironment(options.harness, environment)
        : environment,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const quotaSignals: SubscriptionQuotaSignal[] = [];
    const seenQuotaSignals = new Set<string>();
    let pendingQuotaLine = "";
    let discardQuotaLine = false;
    const captureQuotaLine = (line: string) => {
      if (!options.harness) return;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const novel = parseSubscriptionQuotaEvent(options.harness, event).filter(
        (signal) => {
          const key = JSON.stringify({ ...signal, observedAt: undefined });
          if (seenQuotaSignals.has(key)) return false;
          seenQuotaSignals.add(key);
          return true;
        }
      );
      quotaSignals.push(...novel);
      emitSubscriptionQuotaEvidence(novel, {
        KOED_BENCHMARK_PROGRESS:
          environment.KOED_BENCHMARK_PROGRESS ??
          process.env.KOED_BENCHMARK_PROGRESS
      });
    };
    const captureQuotaChunk = (chunk: string) => {
      if (!options.harness) return;
      const pieces = chunk.split("\n");
      for (let index = 0; index < pieces.length; index++) {
        if (index > 0) {
          if (!discardQuotaLine) captureQuotaLine(pendingQuotaLine);
          pendingQuotaLine = "";
          discardQuotaLine = false;
        }
        if (!discardQuotaLine) {
          pendingQuotaLine += pieces[index];
          if (pendingQuotaLine.length > 262_144) {
            pendingQuotaLine = "";
            discardQuotaLine = true;
          }
        }
      }
    };
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const signalTree = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") {
          spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            windowsHide: true
          });
        } else process.kill(-child.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    const stop = (signal: NodeJS.Signals) => {
      signalTree(signal);
      if (signal !== "SIGKILL" && !escalation)
        escalation = setTimeout(
          () => signalTree("SIGKILL"),
          terminationGraceMs
        );
    };
    const unregister = registerCommand(stop);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(escalation);
      // A native parent can exit before an MCP descendant; do not leave it running.
      signalTree("SIGKILL");
      unregister();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop("SIGTERM");
    }, options.timeoutMs ?? 180_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      captureQuotaChunk(String(chunk));
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8_000);
    });
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (exitCode) => {
      cleanup();
      captureQuotaChunk("\n");
      resolve({
        stdout,
        stderr,
        exitCode: timedOut ? -1 : exitCode,
        quotaSignals
      });
    });
  });
}

/** Read-only supported app-server RPCs. No thread, turn, model call or billing fallback. */
export function probeCodexSubscriptionQuota(
  binary: string,
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<{
  available: boolean;
  signals: SubscriptionQuotaSignal[];
  reason: "unavailable" | "timeout" | "not_subscription" | null;
}> {
  return new Promise((resolve) => {
    const env = {
      ...benchmarkNativeClientEnvironment("codex", options.env ?? process.env)
    };
    delete env.OPENAI_API_KEY;
    const child = spawn(binary, ["app-server", "--listen", "stdio://"], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      detached: process.platform !== "win32",
      windowsHide: true
    });
    const outcome: Awaited<ReturnType<typeof probeCodexSubscriptionQuota>> = {
      available: false,
      signals: [],
      reason: "unavailable"
    };
    let pending = "";
    let finished = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    const unregister = registerCommand(stop);
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.end();
      stop("SIGTERM");
      escalation = setTimeout(() => stop("SIGKILL"), terminationGraceMs);
    };
    const timer = setTimeout(() => {
      outcome.reason = "timeout";
      finish();
    }, options.timeoutMs ?? 10_000);
    const send = (id: number, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    };
    child.stdin.on("error", () => finish());
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (finished) return;
      pending += chunk;
      if (Buffer.byteLength(pending) > 262144) {
        finish();
        return;
      }
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
        } catch {
          finish();
          return;
        }
        if (!event || typeof event !== "object") {
          finish();
          return;
        }
        if (event.error) {
          outcome.signals.push(
            ...parseSubscriptionQuotaEvent("codex", {
              type: "error",
              error: event.error
            })
          );
          finish();
          return;
        }
        if (event.id === 1) {
          child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
          send(2, "account/read", { refreshToken: false });
        } else if (event.id === 2) {
          const result = event.result as
            | { account?: { type?: string } }
            | undefined;
          if (result?.account?.type !== "chatgpt") {
            outcome.reason = "not_subscription";
            finish();
            return;
          }
          send(3, "account/rateLimits/read", {});
        } else if (event.id === 3) {
          outcome.signals.push(...parseSubscriptionQuotaEvent("codex", event));
          outcome.available = outcome.signals.some(
            (signal) => signal.source === "codex_account_rate_limits"
          );
          outcome.reason = outcome.available ? null : "unavailable";
          finish();
          return;
        } else if (event.method === "account/rateLimits/updated") {
          outcome.signals.push(...parseSubscriptionQuotaEvent("codex", event));
        }
      }
    });
    const closed = () => {
      clearTimeout(timer);
      clearTimeout(escalation);
      stop("SIGKILL");
      unregister();
      resolve(outcome);
    };
    child.once("error", closed);
    child.once("close", closed);
    send(1, "initialize", {
      clientInfo: { name: "koed-benchmark-quota-status", version: "0.1.0" },
      capabilities: {}
    });
  });
}
