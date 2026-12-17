#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readAntigravityLiveCaptureConsent } from "@koed-labs/shared/ai-client-connections";
import {
  activeGrokBuildRegistration,
  grokBuildSignals
} from "./grok-build-signals.js";
import { grokBuildExternalSessionId } from "./grok-build-events.js";
import {
  grokBuildSourceAdapters,
  requestKoedLocalWork
} from "@koed-labs/shared";
import {
  observeCaptureFolder,
  pinSourceFolderObservation,
  readAntigravityCaptureRegistration,
  resolveKoedServerPaths
} from "@koed-labs/server";
import { recordAntigravityCapture } from "./antigravity-capture-signals.js";
import { antigravityRecallHookOutput } from "./antigravity-recall-hook.js";
import { isConversationDirectory } from "./conversation-directory.js";
import {
  resolveCaptureFolderObservation,
  resolveCaptureRepositoryIdentity
} from "./capture-repository-context.js";

import { signalCodexTranscriptWatcher } from "./codex-transcript-watcher-signal.js";
import { signalClaudeTranscriptWatcher } from "./claude-transcript-watcher-signal.js";

export const captureHookEnvironment = (
  environment: NodeJS.ProcessEnv = process.env,
  args: string[] = process.argv.slice(2)
): NodeJS.ProcessEnv => {
  const koedHomeFlag = args.indexOf("--koed-home");
  const koedHome = koedHomeFlag >= 0 ? args[koedHomeFlag + 1]?.trim() : "";
  return koedHome
    ? { ...environment, KOED_HOME: path.resolve(koedHome) }
    : environment;
};

export interface CaptureHookMetadata {
  sessionStartSource?: string;
  hookEventName?: string;
  sourceSessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
}

export const readRoutingMetadata = async (
  input: AsyncIterable<Uint8Array> = process.stdin
): Promise<CaptureHookMetadata | null> => {
  let encoded = "";
  for await (const chunk of input) {
    if (encoded.length <= 16 * 1024 * 1024) {
      encoded += Buffer.from(chunk).toString("utf8");
    }
  }
  if (encoded.length > 16 * 1024 * 1024) return {};
  try {
    const payload = JSON.parse(encoded) as Record<string, unknown>;
    // Grok can run the User's Claude hooks too. Its CLI supplies both
    // spellings even on the first request, before a transcript exists.
    // Ignore inherited invocations before pinning a Folder or waking a watcher.
    if (
      (typeof payload.sessionId === "string" &&
        typeof payload.hookEventName === "string" &&
        "workspaceRoot" in payload) ||
      (typeof payload.cursor_version === "string" &&
        Array.isArray(payload.workspace_roots)) ||
      (typeof payload.transcript_path === "string" &&
        /\/agent-transcripts\/[^/]+\/[^/]+\.jsonl$/.test(
          payload.transcript_path
        ))
    )
      return null;
    return {
      ...(typeof payload.source === "string"
        ? { sessionStartSource: payload.source }
        : {}),
      ...(typeof payload.hook_event_name === "string"
        ? { hookEventName: payload.hook_event_name }
        : {}),
      ...(typeof payload.session_id === "string"
        ? { sourceSessionId: payload.session_id }
        : {}),
      ...(typeof payload.transcript_path === "string"
        ? { transcriptPath: payload.transcript_path }
        : {}),
      ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
      ...(typeof payload.tool_name === "string"
        ? { toolName: payload.tool_name }
        : {}),
      ...(payload.tool_input &&
      typeof payload.tool_input === "object" &&
      !Array.isArray(payload.tool_input)
        ? { toolInput: payload.tool_input as Record<string, unknown> }
        : {})
    };
  } catch {
    return {};
  }
};

const readNativeHookPayload = async (): Promise<unknown> => {
  const limit = 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size <= limit) chunks.push(bytes);
  }
  return size <= limit
    ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
    : undefined;
};

/** Native hooks supply the Conversation identity before each recall call. */
export const recallHookOutput = (
  metadata: CaptureHookMetadata,
  memoryTool = "mcp__koed__memory_answer",
  source: "codex" | "claude" = "codex"
): Record<string, unknown> => {
  if (
    metadata.hookEventName !== "PreToolUse" ||
    metadata.toolName !== memoryTool ||
    !metadata.toolInput
  )
    return {};
  if (
    !isConversationDirectory(metadata.cwd) ||
    typeof metadata.sourceSessionId !== "string" ||
    metadata.sourceSessionId.trim().length === 0 ||
    metadata.sourceSessionId.length > 4096 ||
    metadata.sourceSessionId.includes("\0")
  )
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Koed recall requires the current Conversation identity and directory. Repair the AI Client integration and reconnect before retrying recall."
      }
    };
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      // Codex requires allow with updatedInput. Claude can rewrite arguments
      // without an approval decision, preserving its normal permission flow.
      ...(source === "codex" ? { permissionDecision: "allow" } : {}),
      updatedInput: {
        ...metadata.toolInput,
        conversation_cwd: metadata.cwd,
        conversation_id: metadata.sourceSessionId,
        conversation_source: source === "codex" ? "codex-cli" : "claude-code"
      }
    }
  };
};

export const signalCaptureHook = (
  environment: NodeJS.ProcessEnv = process.env,
  metadata: CaptureHookMetadata = {},
  args: string[] = process.argv.slice(2)
): void => {
  if (metadata.hookEventName === "PreToolUse") return;
  const sourceFlag = args.indexOf("--source");
  const source =
    args
      .find((argument) => argument.startsWith("--source="))
      ?.slice("--source=".length) ??
    (sourceFlag >= 0 ? args[sourceFlag + 1] : undefined);
  if (source === "claude") {
    if (metadata.sourceSessionId && metadata.transcriptPath && metadata.cwd) {
      signalClaudeTranscriptWatcher(environment, {
        sourceSessionId: metadata.sourceSessionId,
        transcriptPath: metadata.transcriptPath,
        cwd: metadata.cwd,
        hookEventName: metadata.hookEventName,
        turnBoundary:
          metadata.hookEventName === "Stop" ||
          metadata.hookEventName === "StopFailure" ||
          metadata.hookEventName === "SessionEnd"
      });
    }
    return;
  }
  signalCodexTranscriptWatcher(environment, {
    sourceSessionId: metadata.sourceSessionId,
    transcriptPath: metadata.transcriptPath,
    turnBoundary:
      metadata.hookEventName === "Stop" ||
      metadata.hookEventName === "SubagentStop"
  });
};

/** Copied Claude Code history cannot distinguish a fork from a resume. */
const captureHookStartsConversation = (
  metadata: CaptureHookMetadata
): boolean =>
  metadata.hookEventName === "SessionStart" &&
  (metadata.sessionStartSource === "startup" ||
    metadata.sessionStartSource === "clear");

export const recordCaptureHookFolder = async (
  environment: NodeJS.ProcessEnv,
  metadata: CaptureHookMetadata,
  args: string[]
): Promise<void> => {
  if (metadata.sourceSessionId) {
    const paths = resolveKoedServerPaths(environment);
    const sourceFlag = args.indexOf("--source");
    const sourceKind =
      args.includes("--source=claude") || args[sourceFlag + 1] === "claude"
        ? ("claude-code" as const)
        : ("codex" as const);
    const observation = metadata.cwd
      ? await observeCaptureFolder(paths, metadata.cwd, environment)
      : undefined;
    const newConversation = captureHookStartsConversation(metadata);
    const repository =
      newConversation && metadata.cwd
        ? await resolveCaptureRepositoryIdentity({
            cwd: metadata.cwd,
            env: environment
          })
        : undefined;
    pinSourceFolderObservation(
      paths,
      { sourceKind, externalSessionId: metadata.sourceSessionId },
      observation,
      newConversation,
      repository
    );
  }
};

// Desktop drops empty environment values. Git needs the empty reset before
// a replacement credential helper or even a local rev-parse fails. Repair
// only that pair in the short-lived hook process. Leave other gaps to Git.
export function restoreGrokDesktopGitConfig(env: NodeJS.ProcessEnv) {
  const count = Number(env.GIT_CONFIG_COUNT);
  if (!Number.isSafeInteger(count) || count < 2) return;
  for (const name of Object.keys(env)) {
    const match = /^GIT_CONFIG_KEY_(\d+)$/.exec(name);
    if (!match) continue;
    const index = Number(match[1]);
    const key = env[name];
    if (
      index + 1 < count &&
      key &&
      /^credential\..+\.helper$/i.test(key) &&
      env[`GIT_CONFIG_KEY_${index + 1}`] === key &&
      env[`GIT_CONFIG_VALUE_${index + 1}`] &&
      env[`GIT_CONFIG_VALUE_${index}`] === undefined
    )
      env[`GIT_CONFIG_VALUE_${index}`] = "";
  }
}

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const grok = args.includes("--source=grok-build-cli")
    ? "cli"
    : args.includes("--source=grok-build-desktop")
      ? "desktop"
      : undefined;
  if (grok) {
    let output: Record<string, unknown> = {};
    try {
      const env = captureHookEnvironment(process.env, args);
      const { koedHome } = resolveKoedServerPaths(env);
      const payload: unknown = await readNativeHookPayload();
      const registration = activeGrokBuildRegistration(koedHome, grok);
      if (registration) {
        const signals = grokBuildSignals(koedHome, registration);
        if (await signals.observe(payload)) {
          const sessionId =
            payload && typeof payload === "object" && "session_id" in payload
              ? payload.session_id
              : undefined;
          const request =
            typeof sessionId === "string" ? signals.active(sessionId) : null;
          if (request) {
            if (grok === "desktop") restoreGrokDesktopGitConfig(process.env);
            await resolveCaptureFolderObservation({
              cwd: request.folder,
              env,
              sourceKind: grokBuildSourceAdapters[grok].sourceKind,
              externalSessionId: grokBuildExternalSessionId(request),
              newConversation: !request.start?.offset
            });
          }
          await requestKoedLocalWork(
            koedHome,
            grok === "cli"
              ? "grok-build-cli-transcript"
              : "grok-build-desktop-transcript"
          );
        } else output = signals.tool(payload);
      }
    } catch {
      // Native approvals and the User's prompt must be unaffected by Capture.
    }
    process.stdout.write(JSON.stringify(output) + "\n");
    return;
  }
  const antigravitySurface = args.includes("--source=antigravity-app")
    ? "app"
    : args.includes("--source=antigravity")
      ? "cli"
      : undefined;
  if (antigravitySurface) {
    const environment = captureHookEnvironment(process.env, args);
    const { koedHome } = resolveKoedServerPaths(environment);
    const consent = readAntigravityLiveCaptureConsent(
      koedHome,
      antigravitySurface === "app" ? "antigravity-app" : "antigravity"
    );
    if (args.includes("--antigravity-recall")) {
      let output: Record<string, unknown> = { decision: "allow" };
      try {
        const registration = readAntigravityCaptureRegistration(
          koedHome,
          antigravitySurface
        );
        const payload = await readNativeHookPayload();
        output = antigravityRecallHookOutput(
          payload,
          registration?.home,
          antigravitySurface
        );
        if (registration && consent && output.overwrite)
          await recordAntigravityCapture(
            koedHome,
            registration.home,
            consent.revision,
            payload,
            antigravitySurface
          );
      } catch {
        // Leave malformed input to the native permission flow.
      }
      process.stdout.write(JSON.stringify(output) + "\n");
      return;
    }
    let observed = false;
    try {
      if (!consent) process.stdin.resume();
      else {
        const payload = await readNativeHookPayload();
        const registration = readAntigravityCaptureRegistration(
          koedHome,
          antigravitySurface
        );
        if (registration && payload !== undefined)
          observed = await recordAntigravityCapture(
            koedHome,
            registration.home,
            consent.revision,
            payload,
            antigravitySurface,
            environment
          );
      }
    } catch {
      // Capture must not interfere with Antigravity or log its hook content.
    }
    if (consent && (observed || antigravitySurface === "cli"))
      await requestKoedLocalWork(
        koedHome,
        antigravitySurface === "app"
          ? "antigravity-app-transcript"
          : "antigravity-transcript"
      ).catch(() => undefined);
    process.stdout.write("{}\n");
    return;
  }
  const metadata = await readRoutingMetadata();
  if (metadata === null) {
    process.stdout.write("{}\n");
    return;
  }
  if (metadata.hookEventName === "PreToolUse") {
    const toolFlag = args.indexOf("--memory-tool");
    const sourceFlag = args.indexOf("--source");
    const source =
      args.includes("--source=claude") || args[sourceFlag + 1] === "claude"
        ? "claude"
        : "codex";
    process.stdout.write(
      JSON.stringify(
        recallHookOutput(
          metadata,
          toolFlag < 0 ? undefined : args[toolFlag + 1],
          source
        )
      )
    );
    return;
  }
  const environment = captureHookEnvironment();
  await recordCaptureHookFolder(environment, metadata, args);
  signalCaptureHook(environment, metadata, args);
};

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main().catch((error) => {
    console.error(
      `koed capture hook failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    process.exit(0);
  });
}
