import { resolveHistoricalCaptureRepositoryIdentity } from "./historical-repository-context.js";
import { repositoryIdentitySchema } from "@koed-labs/shared";
import {
  readSourceRepositoryIdentity,
  resolveKoedServerPaths,
  listProjectMetadata
} from "@koed-labs/server";
import {
  recordedCaptureFolderObservation,
  currentCaptureFolderObservation
} from "./capture-repository-context.js";
import { createHash } from "node:crypto";
import {
  existsSync,
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  watch,
  writeFileSync,
  type Dirent,
  type FSWatcher,
  type Stats
} from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";

import { MemoryApiClient, MemoryApiError, defaultConfig } from "./index.js";
import {
  completeTranscriptBoundary,
  countTranscriptLines,
  ingestCodexTranscriptJournal,
  type CodexTranscriptJournalClient,
  type ConversationSourceArtifact
} from "./codex-transcript-journal.js";
import { logger } from "./logger.js";
import {
  extractTranscriptSessionMetadata,
  parseTranscriptJournalBytes,
  type TranscriptContext
} from "./codex-transcript-parser.js";
import {
  acknowledgeCodexTranscriptTurnBoundary,
  readCodexTranscriptTurnBoundary,
  watcherWakePath
} from "./codex-transcript-watcher-signal.js";
import type { ProjectMetadataV1 } from "@koed-labs/shared";
import type { CodexHistoricalCandidate } from "./codex-historical-ingestion.js";
import { CodexCompressedTranscriptReader } from "./codex-compressed-transcript.js";
import { resolveLocalAiClientInstance } from "./ai-client-instance-registry.js";
import { resolveCodexAppServerBinary } from "./codex-app-server-runner.js";
import {
  createCodexHistoryMetadataReader,
  isCodexHistoryThreadFailure,
  type CodexHistoryMetadataReader
} from "./codex-history-metadata.js";

export {
  signalCodexTranscriptWatcher,
  watcherWakePath
} from "./codex-transcript-watcher-signal.js";
import { resourceProfileValues } from "@koed-labs/shared/resource-profiles";
export { completeTranscriptBoundary } from "./codex-transcript-journal.js";

const WATCHER_VERSION = 5;
const SOURCE_START_CONTEXT_WAIT_MS = 10_000;
const TRANSCRIPT_PATTERN = /^rollout-.*\.jsonl(?:\.zst)?$/;

export interface CodexTranscriptWatcherConfig {
  roots: string[];
  koedHome: string;
  futureCaptureOnly?: boolean;
  debounceMs: number;
  pollMs: number;
  turnBoundarySettleMs: number;
  maxEntriesPerScan: number;
  maxFilesPerScan: number;
  maxBytesPerBatch: number;
  historyMetadata?: {
    binary: string;
    codexHome: string;
    env: NodeJS.ProcessEnv;
  };
}

interface WatcherSnapshot {
  state: "starting" | "running" | "stopped";
  startedAt: string;
  lastScanAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastErrorCode: string | null;
  scans: number;
  filesDiscovered: number;
  sourcesRegistered: number;
  batchesIngested: number;
  recordsIngested: number;
  bytesAdvanced: number;
}

export type CodexTranscriptWatcherClient = CodexTranscriptJournalClient;

export interface CodexTranscriptWatcherHandle {
  scanNow(): Promise<void>;
  wake(): void;
  stop(): Promise<void>;
  snapshot(): WatcherSnapshot;
}

export interface CodexHistoricalCandidateObserver {
  offerCandidates(
    candidates: readonly CodexHistoricalCandidate[],
    inventoryComplete?: boolean,
    unresolvedCandidateIds?: readonly string[]
  ): void;
  selectionFor(
    sourceSessionId: string
  ): { frontierOffset: number; frontierLine: number } | undefined;
}

const positiveInt = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  maximum: number
): number => {
  const parsed = Number.parseInt(env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(parsed, maximum)
    : fallback;
};

const uniqueAbsoluteRoots = (values: string[]): string[] => [
  ...new Set(values.map((value) => path.resolve(value)))
];

const containsPath = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
};

const environmentHome = (env: NodeJS.ProcessEnv): string =>
  path.resolve(
    (process.platform === "win32" ? (env.USERPROFILE ?? env.HOME) : env.HOME) ??
      os.homedir()
  );

const configuredTranscriptRoot = (
  value: string,
  home: string,
  setting = "MEMORY_CODEX_TRANSCRIPT_ROOTS"
): string => {
  if (!path.isAbsolute(value)) {
    throw new Error(`${setting} entries must be absolute`);
  }
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root || containsPath(resolved, home)) {
    throw new Error(`${setting} entry is too broad`);
  }
  if (existsSync(resolved)) {
    const canonical = realpathSync(resolved);
    const canonicalHome = existsSync(home) ? realpathSync(home) : home;
    if (
      canonical === path.parse(canonical).root ||
      containsPath(canonical, canonicalHome)
    )
      throw new Error(`${setting} entry is too broad`);
  }
  return resolved;
};

// Setup records where Codex is installed. A packaged app started from Finder
// does not inherit the shell PATH, so the command name alone may not resolve.
// An unusable registration must not stop capture from starting.
const registeredCodexExecutable = (
  env: NodeJS.ProcessEnv
): string | undefined => {
  try {
    return resolveLocalAiClientInstance({
      instanceId: "codex.default",
      driverId: "codex",
      env
    })?.executablePath;
  } catch {
    logger.warn(
      { aiClient: "codex" },
      "registered Codex instance is unusable; history metadata uses the Codex command name"
    );
    return undefined;
  }
};

export const resolveCodexTranscriptWatcherConfig = (
  env: NodeJS.ProcessEnv = process.env
): CodexTranscriptWatcherConfig => {
  const home = environmentHome(env);
  const configuredCodexHome = env.CODEX_HOME?.trim();
  const codexHome = configuredCodexHome
    ? configuredTranscriptRoot(configuredCodexHome, home, "CODEX_HOME")
    : path.join(home, ".codex");
  const configuredRoots = env.MEMORY_CODEX_TRANSCRIPT_ROOTS?.split(
    path.delimiter
  )
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => configuredTranscriptRoot(value, home));
  const koedHome = path.resolve(env.KOED_HOME ?? path.join(home, ".koed"));
  return {
    roots: uniqueAbsoluteRoots(
      configuredRoots?.length
        ? configuredRoots
        : [
            path.join(codexHome, "sessions"),
            path.join(codexHome, "archived_sessions")
          ]
    ),
    koedHome,
    futureCaptureOnly: env.KOED_HEADLESS_FUTURE_CAPTURE_ONLY === "1",
    historyMetadata: {
      binary:
        registeredCodexExecutable({ ...env, KOED_HOME: koedHome }) ??
        resolveCodexAppServerBinary(env),
      codexHome,
      env: { ...env }
    },
    debounceMs: positiveInt(
      env,
      "MEMORY_CODEX_TRANSCRIPT_DEBOUNCE_MS",
      200,
      10_000
    ),
    pollMs: positiveInt(
      env,
      "MEMORY_CODEX_TRANSCRIPT_POLL_MS",
      resourceProfileValues("balanced", 1).transcriptPollMs,
      60_000
    ),
    turnBoundarySettleMs: positiveInt(
      env,
      "MEMORY_CODEX_TRANSCRIPT_TURN_SETTLE_MS",
      500,
      5_000
    ),
    maxEntriesPerScan: positiveInt(
      env,
      "MEMORY_CODEX_TRANSCRIPT_MAX_ENTRIES_PER_SCAN",
      4_000,
      100_000
    ),
    maxFilesPerScan: positiveInt(
      env,
      "MEMORY_CODEX_TRANSCRIPT_MAX_FILES_PER_SCAN",
      200,
      5_000
    ),
    maxBytesPerBatch: positiveInt(
      env,
      "MEMORY_CODEX_TRANSCRIPT_MAX_BYTES_PER_BATCH",
      1_048_576,
      16_777_216
    )
  };
};

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const watcherStatePath = (
  config: Pick<CodexTranscriptWatcherConfig, "koedHome">
): string =>
  path.join(config.koedHome, "state", "codex-transcript-watcher.json");

type DiscoveryPage = {
  files: string[];
  cycleComplete: boolean;
  directoryError?: Error;
};

type ConversationFrontier = { frontier: number; tailDigest: string };

type WatcherActivationState = {
  activatedAt: number | null;
  baselineFileFrontiers: Map<string, number | null>;
  // Keyed by Codex session id so a frontier survives plain/compressed storage
  // replacement, which changes the file key.
  baselineConversationFrontiers: Map<string, ConversationFrontier>;
};

const emptyActivationState = (): WatcherActivationState => ({
  activatedAt: null,
  baselineFileFrontiers: new Map(),
  baselineConversationFrontiers: new Map()
});

const readActivationState = (
  config: Pick<CodexTranscriptWatcherConfig, "koedHome">,
  restoring = false
): WatcherActivationState => {
  try {
    const parsed = JSON.parse(
      readFileSync(watcherStatePath(config), "utf8")
    ) as {
      version?: number;
      activatedAt?: string;
      activatedAtMs?: number;
      baselineFileFrontiers?: unknown;
      baselineConversationFrontiers?: unknown;
    };
    if (parsed.version !== WATCHER_VERSION) {
      if (
        !restoring &&
        typeof parsed.version === "number" &&
        Number.isInteger(parsed.version) &&
        parsed.version > 0 &&
        parsed.version < WATCHER_VERSION
      )
        return emptyActivationState();
      throw new Error("invalid_version");
    }
    // The original v5 writer included file frontiers. The Conversation
    // frontier map was introduced later without changing the version.
    if (parsed.baselineFileFrontiers === undefined)
      throw new Error("missing_file_frontiers");
    for (const map of [
      parsed.baselineFileFrontiers,
      parsed.baselineConversationFrontiers
    ]) {
      if (
        map !== undefined &&
        (!map || typeof map !== "object" || Array.isArray(map))
      )
        throw new Error("invalid_frontiers");
    }
    const frontiers = new Map<string, number | null>();
    if (
      parsed.baselineFileFrontiers &&
      typeof parsed.baselineFileFrontiers === "object"
    ) {
      for (const [fileKey, frontier] of Object.entries(
        parsed.baselineFileFrontiers
      )) {
        if (frontier === null) {
          frontiers.set(fileKey, null);
        } else if (
          typeof frontier === "number" &&
          Number.isSafeInteger(frontier) &&
          frontier >= 0
        ) {
          frontiers.set(fileKey, frontier);
        } else throw new Error("invalid_frontier");
      }
    }
    const conversationFrontiers = new Map<string, ConversationFrontier>();
    if (
      parsed.baselineConversationFrontiers &&
      typeof parsed.baselineConversationFrontiers === "object"
    ) {
      for (const [sessionId, entry] of Object.entries(
        parsed.baselineConversationFrontiers
      )) {
        const { frontier, tailDigest } = (entry ?? {}) as Record<
          string,
          unknown
        >;
        if (
          typeof frontier === "number" &&
          Number.isSafeInteger(frontier) &&
          frontier >= 0 &&
          typeof tailDigest === "string" &&
          /^[0-9a-f]{64}$/.test(tailDigest)
        ) {
          conversationFrontiers.set(sessionId, { frontier, tailDigest });
        } else throw new Error("invalid_conversation_frontier");
      }
    }
    const activatedAt =
      parsed.activatedAtMs ?? Date.parse(parsed.activatedAt ?? "");
    if (
      (parsed.activatedAtMs !== undefined ||
        parsed.activatedAt !== undefined) &&
      (!Number.isFinite(activatedAt) ||
        !Number.isFinite(new Date(activatedAt).getTime()))
    )
      throw new Error("invalid_activation");
    return {
      activatedAt: Number.isFinite(activatedAt) ? activatedAt : null,
      baselineFileFrontiers: frontiers,
      baselineConversationFrontiers: conversationFrontiers
    };
  } catch (error) {
    if (!restoring && (error as NodeJS.ErrnoException).code === "ENOENT")
      return emptyActivationState();
    throw new Error("codex_activation_checkpoint_unreadable", { cause: error });
  }
};

export const readCodexWatcherActivation = (koedHome: string) => {
  const { activatedAt } = readActivationState({ koedHome });
  if (activatedAt !== null && Number.isFinite(new Date(activatedAt).getTime()))
    return new Date(activatedAt).toISOString();
};

const persistActivationState = (
  config: CodexTranscriptWatcherConfig,
  state: WatcherActivationState
): void => {
  const statePath = watcherStatePath(config);
  mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const temporary = `${statePath}.${process.pid}.tmp`;
  writeFileSync(
    temporary,
    `${JSON.stringify({
      version: WATCHER_VERSION,
      ...(state.activatedAt === null
        ? {}
        : {
            activatedAt: new Date(state.activatedAt).toISOString(),
            activatedAtMs: state.activatedAt
          }),
      baselineFileFrontiers: Object.fromEntries(state.baselineFileFrontiers),
      baselineConversationFrontiers: Object.fromEntries(
        state.baselineConversationFrontiers
      )
    })}\n`,
    { mode: 0o600 }
  );
  renameSync(temporary, statePath);
};

const activate = (
  config: CodexTranscriptWatcherConfig,
  baseline: Omit<WatcherActivationState, "activatedAt">
): number => {
  const activatedAt = performance.timeOrigin + performance.now();
  persistActivationState(config, { ...baseline, activatedAt });
  return activatedAt;
};

const FRONTIER_TAIL_DIGEST_BYTES = 64 * 1024;

// Digests a bounded window of decoded bytes ending at a frontier, so a storage
// replacement can be verified without rereading the whole Conversation.
const frontierTailDigest = (
  transcriptPath: string,
  frontier: number
): string => {
  const start = Math.max(0, frontier - FRONTIER_TAIL_DIGEST_BYTES);
  const buffer = Buffer.allocUnsafe(frontier - start);
  const descriptor = openSync(transcriptPath, "r");
  try {
    if (
      readSync(descriptor, buffer, 0, buffer.byteLength, start) !==
      buffer.byteLength
    ) {
      throw new Error("transcript_source_short_read");
    }
  } finally {
    closeSync(descriptor);
  }
  return createHash("sha256").update(buffer).digest("hex");
};

const hasPreferredPlainSibling = async (
  transcriptPath: string
): Promise<boolean> => {
  const sibling = await lstat(transcriptPath.slice(0, -4)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  );
  return sibling?.isFile() === true;
};

class BoundedTranscriptDiscovery {
  private directoryError?: Error;
  private directories: string[] = [];
  private current?: { path: string; entries: Dirent[]; index: number };

  constructor(private readonly config: CodexTranscriptWatcherConfig) {}

  async scan(): Promise<DiscoveryPage> {
    if (!this.current && this.directories.length === 0) {
      this.directoryError = undefined;
      this.directories.push(...this.config.roots);
    }
    const files: string[] = [];
    let entries = 0;
    while (
      entries < this.config.maxEntriesPerScan &&
      files.length < this.config.maxFilesPerScan
    ) {
      if (!this.current && !(await this.openNextDirectory())) break;
      const child = this.current!.entries[this.current!.index++];
      if (!child) {
        this.current = undefined;
        continue;
      }
      entries += 1;
      if (child.isSymbolicLink()) continue;
      const childPath = path.join(this.current!.path, child.name);
      if (child.isDirectory()) {
        this.directories.push(childPath);
        this.directories.sort((left, right) => right.localeCompare(left));
      } else if (child.isFile() && TRANSCRIPT_PATTERN.test(child.name)) {
        if (
          child.name.endsWith(".zst") &&
          (await hasPreferredPlainSibling(childPath))
        )
          continue;
        files.push(childPath);
      }
    }
    return {
      files,
      directoryError: this.directoryError,
      cycleComplete: !this.current && this.directories.length === 0
    };
  }

  close(): void {
    this.current = undefined;
  }

  private async openNextDirectory(): Promise<boolean> {
    while (this.directories.length > 0) {
      const directory = this.directories.shift()!;
      try {
        const details = await lstat(directory);
        if (details.isSymbolicLink()) continue;
        if (!details.isDirectory()) throw new Error("not_a_directory");
        const entries = await readdir(directory, { withFileTypes: true });
        entries.sort((left, right) => right.name.localeCompare(left.name));
        this.current = { path: directory, entries, index: 0 };
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        // Keep visiting healthy roots for live capture. A single failure
        // invalidates the entire inventory, including later bounded pages.
        this.directoryError ??= new Error(
          "codex_discovery_directory_unreadable",
          {
            cause: error
          }
        );
      }
    }
    return false;
  }
}

export const discoverCodexTranscripts = async (
  config: CodexTranscriptWatcherConfig
): Promise<string[]> => {
  const discovery = new BoundedTranscriptDiscovery(config);
  try {
    const page = await discovery.scan();
    if (page.directoryError) throw page.directoryError;
    return page.files;
  } finally {
    discovery.close();
  }
};

const responseValue = <T>(
  response: Record<string, unknown>,
  key: string
): T => {
  const value = response[key];
  if (!value || typeof value !== "object") {
    throw new Error(`watcher_api_response_missing_${key}`);
  }
  return value as T;
};

// Codex can replace a transcript with its plain or compressed sibling. Callers
// still revalidate confinement and decoded identity for whichever path exists.
const currentStorageSibling = (transcriptPath: string): string => {
  if (existsSync(transcriptPath)) return transcriptPath;
  const sibling = transcriptPath.endsWith(".jsonl")
    ? `${transcriptPath}.zst`
    : transcriptPath.endsWith(".jsonl.zst")
      ? transcriptPath.slice(0, -".zst".length)
      : undefined;
  return sibling && existsSync(sibling) ? sibling : transcriptPath;
};

const sourceIdentity = (
  transcriptPath: string,
  boundary: number,
  maxBytes: number
): { sessionId: string; context: TranscriptContext } | null => {
  if (boundary === 0) return null;
  const requestedBytes = Math.min(boundary, maxBytes);
  const buffer = Buffer.allocUnsafe(requestedBytes);
  const descriptor = openSync(transcriptPath, "r");
  try {
    const bytesRead = readSync(descriptor, buffer, 0, requestedBytes, 0);
    if (bytesRead !== requestedBytes) {
      throw new Error("transcript_source_short_read");
    }
  } finally {
    closeSync(descriptor);
  }
  const completeBytes =
    requestedBytes === boundary
      ? buffer
      : buffer.subarray(0, buffer.lastIndexOf(0x0a) + 1);
  if (completeBytes.byteLength === 0) {
    throw new Error("transcript_identity_record_exceeds_max_bytes");
  }
  const parsed = parseTranscriptJournalBytes({
    bytes: completeBytes,
    absoluteStartOffset: 0,
    lineIndexOffset: 0
  });
  const context = extractTranscriptSessionMetadata(parsed.records);
  return context.transcriptSessionId
    ? { sessionId: context.transcriptSessionId, context }
    : null;
};

const projectFromContext = (
  context: TranscriptContext
): Record<string, unknown> => {
  const cwd = context.transcriptMetadata.cwd;
  if (typeof cwd !== "string" || !cwd.trim()) return {};
  return {
    name: path.basename(cwd),
    path: cwd,
    cwd,
    fingerprint: sha256(`codex-project:${cwd}`)
  };
};

const sourceProjectId = (context: TranscriptContext): string | undefined => {
  const project = projectFromContext(context);
  for (const value of [
    project.projectId,
    project.path,
    project.cwd,
    context.transcriptMetadata.cwd
  ]) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
};

const transcriptSourceStartTime = (context: TranscriptContext): number => {
  const timestamp = context.transcriptMetadata.timestamp;
  if (typeof timestamp !== "string") {
    throw new Error("transcript_source_created_at_missing");
  }
  const sourceStartedAt = Date.parse(timestamp);
  if (!Number.isFinite(sourceStartedAt)) {
    throw new Error("transcript_source_created_at_missing");
  }
  return sourceStartedAt;
};

const recordTimestamp = (value: unknown): string | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const container of [record, record.payload, record.item]) {
    if (
      !container ||
      typeof container !== "object" ||
      Array.isArray(container)
    ) {
      continue;
    }
    for (const key of ["timestamp", "time", "created_at", "createdAt"]) {
      const raw = (container as Record<string, unknown>)[key];
      if (typeof raw !== "string" && typeof raw !== "number") continue;
      const parsed = new Date(
        typeof raw === "number" && raw < 10_000_000_000 ? raw * 1_000 : raw
      );
      if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
  }
  return null;
};

// Matches the max single-record size already used elsewhere for this same
// concern (see codex-transcript-journal.ts's completeTranscriptBoundary).
const MAX_TRANSCRIPT_ACTIVITY_SCAN_BYTES = 16 * 1024 * 1024;

const timestampsFromAligned = (aligned: Buffer): string[] =>
  aligned
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return recordTimestamp(JSON.parse(line));
      } catch {
        return null;
      }
    })
    .filter((value): value is string => value !== null);

export const latestTranscriptActivity = (
  transcriptPath: string,
  boundary: number,
  maximumBytes: number,
  context: TranscriptContext
): string | null => {
  const initial = recordTimestamp(context.transcriptMetadata);
  if (boundary === 0) return initial;
  const descriptor = openSync(transcriptPath, "r");
  try {
    let windowBytes = maximumBytes;
    for (;;) {
      const start = Math.max(0, boundary - windowBytes);
      const bytes = Buffer.allocUnsafe(boundary - start);
      const bytesRead = readSync(descriptor, bytes, 0, bytes.byteLength, start);
      if (bytesRead !== bytes.byteLength) return initial;
      if (start === 0) {
        const timestamps = timestampsFromAligned(bytes);
        if (initial) timestamps.push(initial);
        return timestamps.sort().at(-1) ?? null;
      }
      const newline = bytes.indexOf(0x0a);
      // A newline anywhere before the buffer's final byte marks a genuine
      // earlier record boundary: everything after it, through boundary, is
      // one or more complete records safe to parse. A newline only at the
      // final byte (boundary's own terminator, guaranteed present by
      // completeTranscriptBoundary) means the whole window sits inside one
      // record larger than windowBytes -- grow the window so that record's
      // own start, and its timestamp, come into view instead of silently
      // falling back to the transcript's creation timestamp.
      if (newline >= 0 && newline < bytes.byteLength - 1) {
        const timestamps = timestampsFromAligned(bytes.subarray(newline + 1));
        if (initial) timestamps.push(initial);
        return timestamps.sort().at(-1) ?? null;
      }
      if (windowBytes >= MAX_TRANSCRIPT_ACTIVITY_SCAN_BYTES) return initial;
      windowBytes = Math.min(
        windowBytes * 2,
        MAX_TRANSCRIPT_ACTIVITY_SCAN_BYTES
      );
    }
  } finally {
    closeSync(descriptor);
  }
};

const lookupArtifact = async (
  client: CodexTranscriptWatcherClient,
  sourceSessionId: string
): Promise<ConversationSourceArtifact | null> => {
  try {
    const response = await client.lookupConversationSourceArtifact({
      sourceKind: "codex",
      externalSessionId: sourceSessionId
    });
    return responseValue<ConversationSourceArtifact>(response, "artifact");
  } catch (error) {
    if (error instanceof MemoryApiError && error.status === 404) return null;
    throw error;
  }
};

class CodexTranscriptWatcher implements CodexTranscriptWatcherHandle {
  private readonly config: CodexTranscriptWatcherConfig;
  private readonly client: CodexTranscriptWatcherClient;
  private activatedAt: number | null;
  private activationPending = false;
  private baselineFileFrontiers: Map<string, number | null>;
  private baselineConversationFrontiers: Map<string, ConversationFrontier>;
  private readonly discovery: BoundedTranscriptDiscovery;
  private readonly compressedReader: CodexCompressedTranscriptReader;
  private readonly historyMetadataReader?: CodexHistoryMetadataReader;
  private readonly historyMetadataReaders = new Map<
    string,
    CodexHistoryMetadataReader
  >();
  private readonly historyMetadataReads = new Map<
    string,
    ReturnType<CodexHistoryMetadataReader["readThread"]>
  >();
  private readonly historyMetadataFailures = new Map<string, unknown>();
  private readonly historicalObserver?: CodexHistoricalCandidateObserver;
  private readonly historicalCandidates = new Map<
    string,
    CodexHistoricalCandidate
  >();
  private readonly unresolvedHistoricalPaths = new Map<string, string>();
  private readonly watchers: FSWatcher[] = [];
  private readonly hintedTranscriptPaths = new Set<string>();
  private readonly processing = new Set<string>();
  private readonly sourceFailures = new Map<
    string,
    { attempts: number; retryAt: number }
  >();
  private readonly openTurnPolls = new Map<
    string,
    {
      timer?: NodeJS.Timeout;
      delayMs: number;
      size: number;
      modifiedAt: string;
    }
  >();
  private readonly identities = new Map<
    string,
    { sessionId: string; context: TranscriptContext; fileKey: string }
  >();
  private readonly sourcePaths = new Map<
    string,
    {
      transcriptPath: string;
      fileKey: string;
      size: number;
      modifiedAt: string;
      providerCursorOffset: number;
      changeTimeMs: number;
      completeSourceBoundary: number;
      canonicalCursorOffset: number;
    }
  >();
  private readonly metrics: WatcherSnapshot;
  private failureCount = 0;
  private scanPromise: Promise<void> | null = null;
  private scanRequested = false;
  private periodicPollRequested = false;
  private knownSourcePollCursor = 0;
  private discoverySweepActive = false;
  private discoverySweepPending = false;
  private historicalInventoryIncomplete = false;
  private debounceTimer?: NodeJS.Timeout;
  private periodicTimer?: NodeJS.Timeout;
  private turnBoundarySettleTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    client: CodexTranscriptWatcherClient,
    config: CodexTranscriptWatcherConfig,
    historicalObserver?: CodexHistoricalCandidateObserver,
    historyMetadataReader?: CodexHistoryMetadataReader
  ) {
    this.client = client;
    this.config = config;
    this.historicalObserver = historicalObserver;
    this.historyMetadataReader = historyMetadataReader;
    let activationState: WatcherActivationState;
    try {
      activationState = readActivationState(config);
    } catch {
      this.activationPending = true;
      activationState = emptyActivationState();
    }
    this.activatedAt = activationState.activatedAt;
    this.baselineFileFrontiers = activationState.baselineFileFrontiers;
    this.baselineConversationFrontiers =
      activationState.baselineConversationFrontiers;
    this.discovery = new BoundedTranscriptDiscovery(config);
    this.compressedReader = new CodexCompressedTranscriptReader(
      config.koedHome
    );
    this.metrics = {
      state: "starting",
      startedAt: new Date().toISOString(),
      lastScanAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastErrorCode: null,
      scans: 0,
      filesDiscovered: 0,
      sourcesRegistered: 0,
      batchesIngested: 0,
      recordsIngested: 0,
      bytesAdvanced: 0
    };
  }

  start(): void {
    this.installFilesystemHints();
    if (this.activatedAt !== null) this.metrics.state = "running";
    this.wake();
    this.periodicTimer = setInterval(() => {
      this.periodicPollRequested = true;
      this.requestScan();
    }, this.config.pollMs);
    this.periodicTimer.unref();
  }

  snapshot(): WatcherSnapshot {
    return { ...this.metrics };
  }

  wake(): void {
    if (this.stopped) return;
    this.discoverySweepPending = true;
    this.requestScan();
  }

  private requestScan(): void {
    if (this.stopped) return;
    this.scanRequested = true;
    if (this.scanPromise || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.runRequestedScan();
    }, this.config.debounceMs);
    this.debounceTimer.unref();
  }

  async scanNow(): Promise<void> {
    if (this.stopped) return;
    this.discoverySweepPending = true;
    this.scanRequested = true;
    return this.runRequestedScan();
  }

  private async runRequestedScan(): Promise<void> {
    if (this.stopped) return;
    if (this.scanPromise) return this.scanPromise;
    this.scanRequested = false;
    this.scanPromise = this.runScan().finally(() => {
      this.scanPromise = null;
      if (this.scanRequested) this.requestScan();
    });
    return this.scanPromise;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    if (this.turnBoundarySettleTimer) {
      clearTimeout(this.turnBoundarySettleTimer);
    }
    for (const poll of this.openTurnPolls.values()) {
      if (poll.timer) clearTimeout(poll.timer);
    }
    this.openTurnPolls.clear();
    for (const watcher of this.watchers) watcher.close();
    await this.scanPromise;
    await this.historyMetadataReader?.close();
    for (const reader of this.historyMetadataReaders.values())
      await reader.close();
    this.historyMetadataReaders.clear();
    await this.compressedReader.close();
    this.discovery.close();
    this.metrics.state = "stopped";
    this.writeStatus();
  }

  private installFilesystemHints(): void {
    for (const root of this.config.roots) {
      if (!existsSync(root)) continue;
      try {
        this.watchers.push(
          watch(root, { recursive: true }, (_eventType, filename) => {
            if (this.rememberFilesystemHint(root, filename)) {
              this.requestScan();
            } else {
              this.wake();
            }
          })
        );
      } catch {
        try {
          this.watchers.push(watch(root, () => this.wake()));
        } catch {
          // Capture Hook wake signals remain the authoritative live-ingestion trigger.
        }
      }
    }
    const runDirectory = path.join(this.config.koedHome, "run");
    if (!existsSync(runDirectory)) return;
    const wakeFilename = path.basename(
      watcherWakePath({ KOED_HOME: this.config.koedHome })
    );
    try {
      this.watchers.push(
        watch(runDirectory, (_eventType, filename) => {
          if (filename === wakeFilename) this.wake();
        })
      );
    } catch {
      // A later supported Hook signal or process restart performs bounded catch-up.
    }
  }

  private async processDiscoveryPage(discovery: DiscoveryPage): Promise<void> {
    this.metrics.filesDiscovered += discovery.files.length;
    for (const transcriptPath of discovery.files) {
      if (this.stopped) break;
      await this.serviceFilesystemHints();
      await this.processPathOnce(transcriptPath, this.discoverySweepActive);
    }
  }

  private async runScan(): Promise<void> {
    this.historyMetadataReads.clear();
    this.historyMetadataFailures.clear();
    this.metrics.scans += 1;
    this.metrics.lastScanAt = new Date().toISOString();
    const failuresBefore = this.failureCount;
    try {
      if (this.activationPending) {
        const restored = readActivationState(this.config, true);
        this.activatedAt = restored.activatedAt;
        this.baselineFileFrontiers = restored.baselineFileFrontiers;
        this.baselineConversationFrontiers =
          restored.baselineConversationFrontiers;
        this.activationPending = false;
        if (this.activatedAt !== null) this.metrics.state = "running";
      }
      const periodicPoll = this.periodicPollRequested;
      this.periodicPollRequested = false;
      if (
        periodicPoll &&
        !this.discoverySweepActive &&
        this.historicalInventoryIncomplete
      )
        this.discoverySweepPending = true;
      await this.serviceFilesystemHints();
      await this.serviceKnownSources(
        periodicPoll ? this.config.maxFilesPerScan : undefined
      );
      if (!this.discoverySweepActive && this.discoverySweepPending) {
        this.discoverySweepPending = false;
        this.discoverySweepActive = true;
        this.historicalInventoryIncomplete = false;
        this.historicalCandidates.clear();
      }
      let discovery: DiscoveryPage = { files: [], cycleComplete: true };
      if (this.discoverySweepActive) {
        discovery = await this.discovery.scan();
      } else if (periodicPoll) {
        const newest = new BoundedTranscriptDiscovery(this.config);
        try {
          discovery = await newest.scan();
        } finally {
          newest.close();
        }
      }
      await this.processDiscoveryPage(discovery);
      // An interrupted discovery starts over. Publish the complete baseline
      // atomically before offering history or letting live Capture proceed.
      if (this.stopped) return;
      if (discovery.directoryError) {
        if (this.discoverySweepActive) {
          if (discovery.cycleComplete) {
            // Restart with fresh candidates on the next wake or poll. Avoid
            // spinning on a permanently unavailable directory.
            this.discoverySweepActive = false;
            this.discoverySweepPending = true;
            this.historicalCandidates.clear();
            this.unresolvedHistoricalPaths.clear();
          } else {
            this.scanRequested = true;
          }
        }
        throw discovery.directoryError;
      }
      if (this.activatedAt === null) {
        if (discovery.cycleComplete) {
          this.activatedAt = activate(this.config, {
            baselineFileFrontiers: this.baselineFileFrontiers,
            baselineConversationFrontiers: this.baselineConversationFrontiers
          });
          this.metrics.state = "running";
        }
      }
      if (this.discoverySweepActive) {
        if (this.historicalObserver && this.historyMetadataFailures.size > 0)
          this.historicalInventoryIncomplete = true;
        if (discovery.cycleComplete) {
          this.discoverySweepActive = false;
          // An older transcript can belong to a recent Conversation. Offer a
          // cohort only after discovery has had a chance to find those threads.
          this.offerHistoricalCandidates();
          if (this.discoverySweepPending) this.scanRequested = true;
        } else {
          this.scanRequested = true;
        }
      } else if (periodicPoll) {
        await this.retryUnresolvedHistoricalPaths();
      }
      if (
        this.failureCount === failuresBefore &&
        this.sourceFailures.size === 0
      ) {
        this.metrics.lastSuccessAt = new Date().toISOString();
        this.metrics.lastErrorCode = null;
      }
    } catch (error) {
      this.recordFailure(error);
    } finally {
      this.writeStatus();
    }
  }

  private offerHistoricalCandidates(): void {
    this.historicalObserver?.offerCandidates(
      [...this.historicalCandidates.values()],
      !this.historicalInventoryIncomplete,
      [...new Set(this.unresolvedHistoricalPaths.values())].filter(
        (id) => !this.historicalCandidates.has(id)
      )
    );
  }

  private async retryUnresolvedHistoricalPaths(): Promise<void> {
    const pending = [...this.unresolvedHistoricalPaths].slice(
      0,
      this.config.maxFilesPerScan
    );
    let changed = false;
    for (const [transcriptPath, previousId] of pending) {
      if (this.stopped) return;
      if (!existsSync(transcriptPath)) {
        this.unresolvedHistoricalPaths.delete(transcriptPath);
        this.discoverySweepPending = true;
        continue;
      }
      await this.processPathOnce(transcriptPath, true);
      // Rotate pending paths so a bounded scan will also reach later entries.
      const id = this.unresolvedHistoricalPaths.get(transcriptPath);
      changed ||= id !== previousId;
      if (id !== undefined) {
        this.unresolvedHistoricalPaths.delete(transcriptPath);
        this.unresolvedHistoricalPaths.set(transcriptPath, id);
      }
    }
    if (this.discoverySweepPending) this.scanRequested = true;
    else if (changed) this.offerHistoricalCandidates();
  }

  private rememberFilesystemHint(
    root: string,
    filename: string | Buffer | null
  ): boolean {
    if (filename === null) return false;
    const candidate = path.resolve(root, filename.toString());
    const relative = path.relative(root, candidate);
    if (
      relative === "" ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      !TRANSCRIPT_PATTERN.test(path.basename(candidate))
    ) {
      return false;
    }
    this.hintedTranscriptPaths.add(candidate);
    return true;
  }

  private async serviceFilesystemHints(): Promise<void> {
    const transcriptPaths = [...this.hintedTranscriptPaths];
    this.hintedTranscriptPaths.clear();
    for (const transcriptPath of transcriptPaths) {
      if (this.stopped || !existsSync(transcriptPath)) continue;
      if (
        this.activatedAt === null &&
        transcriptPath.endsWith(".zst") &&
        (await hasPreferredPlainSibling(transcriptPath))
      )
        continue;
      // A hint can refresh a file already visited by this activation sweep.
      // Refresh its historical offer whenever we advance the live baseline.
      await this.processPathOnce(transcriptPath, this.activatedAt === null);
    }
  }

  private async serviceKnownSources(limit?: number): Promise<void> {
    const available = [...this.sourcePaths.values()];
    const observations =
      limit === undefined || available.length <= limit
        ? available
        : Array.from({ length: limit }, (_, index) => {
            const position =
              (this.knownSourcePollCursor + index) % available.length;
            return available[position]!;
          });
    if (limit !== undefined && available.length > 0) {
      this.knownSourcePollCursor =
        (this.knownSourcePollCursor + observations.length) % available.length;
    }
    for (const observation of observations) {
      if (this.stopped || !existsSync(observation.transcriptPath)) continue;
      await this.serviceFilesystemHints();
      if (
        observation.canonicalCursorOffset >= observation.providerCursorOffset &&
        observation.providerCursorOffset >= observation.completeSourceBoundary
      ) {
        const file = await stat(observation.transcriptPath);
        if (
          !file.isFile() ||
          (file.size === observation.size &&
            file.mtime.toISOString() === observation.modifiedAt &&
            file.ctimeMs === observation.changeTimeMs &&
            `${file.dev}:${file.ino}` === observation.fileKey)
        ) {
          continue;
        }
      }
      await this.processPathOnce(observation.transcriptPath);
    }
  }

  private async processPathOnce(
    transcriptPath: string,
    observeHistorical = false
  ): Promise<void> {
    if (this.processing.has(transcriptPath)) return;
    const previousFailure = this.sourceFailures.get(transcriptPath);
    if (previousFailure && Date.now() < previousFailure.retryAt) return;
    this.processing.add(transcriptPath);
    try {
      await this.processTranscript(transcriptPath, observeHistorical);
      this.sourceFailures.delete(transcriptPath);
    } catch (error) {
      const code = watcherErrorCode(error);
      if (
        code === "transcript_prefix_mutated" ||
        code === "transcript_truncated" ||
        code === "codex_history_response_oversized"
      ) {
        // A new filesystem hint cannot repair an already journalled range, and
        // an oversized native thread read does not shrink as the thread grows.
        // Keep retrying for recovery, without letting a damaged file monopolize scans.
        const attempts = Math.min((previousFailure?.attempts ?? 0) + 1, 7);
        this.sourceFailures.delete(transcriptPath);
        this.sourceFailures.set(transcriptPath, {
          attempts,
          retryAt: Date.now() + Math.min(1_000 * 2 ** (attempts - 1), 60_000)
        });
        const maximum = Math.max(this.config.maxFilesPerScan * 10, 100);
        while (this.sourceFailures.size > maximum) {
          const oldest = this.sourceFailures.keys().next().value;
          if (oldest === undefined) break;
          this.sourceFailures.delete(oldest);
        }
      }
      this.recordFailure(error);
    } finally {
      this.processing.delete(transcriptPath);
    }
  }

  private async processTranscript(
    transcriptPath: string,
    observeHistorical: boolean
  ): Promise<void> {
    const { resolvedSource, before } =
      await this.validateConfinedSource(transcriptPath);
    const fileKey = `${before.dev}:${before.ino}`;
    this.rememberBaselineFile(fileKey);
    await this.compressedReader.withMaterialized(
      transcriptPath,
      async (readablePath) => {
        const boundary = completeTranscriptBoundary(
          readablePath,
          this.config.maxBytesPerBatch
        );
        const knownSourceTruncated = [...this.sourcePaths.values()].some(
          (source) =>
            source.transcriptPath === transcriptPath &&
            boundary < source.providerCursorOffset
        );
        const sourceUnchanged = this.sourcePathUnchanged(
          transcriptPath,
          before,
          boundary
        );
        this.rememberBaselineFile(fileKey, boundary);
        const fileFrontier = this.baselineFileFrontiers.get(fileKey);
        const cachedIdentity = this.identities.get(transcriptPath);
        const identityKey = `${fileKey}:${before.ctimeMs}:${before.mtimeMs}`;
        const parsedIdentity =
          cachedIdentity?.fileKey === identityKey
            ? cachedIdentity
            : sourceIdentity(
                readablePath,
                boundary,
                this.config.maxBytesPerBatch
              );
        if (!parsedIdentity) {
          if (knownSourceTruncated) throw new Error("transcript_truncated");
          return;
        }
        const identity = {
          sessionId: parsedIdentity.sessionId,
          context: parsedIdentity.context
        };
        const transcriptStartedAt =
          identity.context.transcriptMetadata.timestamp;
        const sourceStartedBeforeActivation =
          this.activatedAt === null ||
          (typeof transcriptStartedAt === "string" &&
            Date.parse(transcriptStartedAt) <= this.activatedAt);
        if (
          identity.context.transcriptMetadata.history_mode === "paginated" &&
          (this.historyMetadataReader || this.config.historyMetadata)
        ) {
          const home = this.sourceCodexHome(transcriptPath);
          const failure = this.historyMetadataFailures.get(home);
          if (failure) throw failure;
          const lookupKey = JSON.stringify([home, identity.sessionId]);
          let pending = this.historyMetadataReads.get(lookupKey);
          if (!pending) {
            pending = this.sourceMetadataReader(home).then((reader) =>
              reader.readThread(identity.sessionId)
            );
            this.historyMetadataReads.set(lookupKey, pending);
          }
          const current = await pending.catch((error: unknown) => {
            // A thread failure stays cached under its own lookup for this scan;
            // only a connection failure suppresses every thread in the home.
            if (!isCodexHistoryThreadFailure(error)) {
              this.historyMetadataFailures.set(home, error);
            } else if (
              sourceStartedBeforeActivation &&
              this.historicalObserver
            ) {
              this.unresolvedHistoricalPaths.set(
                transcriptPath,
                identity.sessionId
              );
            }
            throw error;
          });
          const currentPath = currentStorageSibling(current.path!);
          const currentResolved = await realpath(currentPath).catch(
            () => undefined
          );
          if (!currentResolved) {
            if (sourceStartedBeforeActivation && this.historicalObserver)
              this.unresolvedHistoricalPaths.set(
                transcriptPath,
                identity.sessionId
              );
            throw new Error("codex_history_current_source_missing");
          }
          if (currentResolved !== resolvedSource) {
            if (this.unresolvedHistoricalPaths.delete(transcriptPath))
              this.discoverySweepPending = true;
            return;
          }
        }
        if (this.activatedAt === null) {
          this.rememberConversationFrontier(
            identity.sessionId,
            readablePath,
            boundary
          );
        }
        const baselineFrontier =
          fileFrontier === undefined && this.activatedAt !== null
            ? this.adoptConversationFrontier(
                fileKey,
                identity.sessionId,
                readablePath,
                boundary
              )
            : fileFrontier;
        this.rememberIdentity(transcriptPath, {
          ...identity,
          fileKey: identityKey
        });
        const sourceProjectPath = sourceProjectId(identity.context);
        const source = {
          sourceKind: "codex" as const,
          externalSessionId: identity.sessionId,
          env: { ...process.env, KOED_HOME: this.config.koedHome }
        };
        const recordedRepository = readSourceRepositoryIdentity(
          resolveKoedServerPaths(source.env),
          source
        );
        const currentProject =
          sourceProjectPath && recordedRepository?.checkoutId
            ? listProjectMetadata(
                resolveKoedServerPaths({
                  ...process.env,
                  KOED_HOME: this.config.koedHome
                })
              ).projects?.find(
                (project) =>
                  project.path.cwd === sourceProjectPath ||
                  project.path.projectRoot === sourceProjectPath
              )
            : null;
        // A path-local catalog entry is not source-time association evidence.
        const sourceProject =
          recordedRepository?.checkoutId &&
          recordedRepository.checkoutId ===
            currentProject?.repository?.checkoutId &&
          recordedRepository.key === currentProject?.repository?.key
            ? currentProject
            : null;
        let registeredArtifact: ConversationSourceArtifact | null | undefined;
        if (observeHistorical) {
          // Live registration removes the local baseline. Its durable frontier
          // still dates the historical prefix if the Operator extends the depth.
          if (
            sourceStartedBeforeActivation &&
            this.activatedAt !== null &&
            baselineFrontier == null
          ) {
            try {
              registeredArtifact = await lookupArtifact(
                this.client,
                identity.sessionId
              );
            } catch (error) {
              // A missing lookup response leaves this candidate's historical
              // boundary unknown. Retry the sweep before freezing the plan.
              if (this.historicalObserver)
                this.historicalInventoryIncomplete = true;
              throw error;
            }
          }
          const frontierOffset = Math.min(
            boundary,
            baselineFrontier ?? registeredArtifact?.liveStartOffset ?? boundary
          );
          const latestActivityAt = latestTranscriptActivity(
            readablePath,
            frontierOffset,
            Math.max(this.config.maxBytesPerBatch, 64 * 1024),
            identity.context
          );
          if (sourceStartedBeforeActivation && latestActivityAt) {
            this.historicalCandidates.set(identity.sessionId, {
              sourceSessionId: identity.sessionId,
              transcriptPath,
              redactedSourceLabel: path.basename(transcriptPath),
              withTranscript: async (consume) => {
                const nativePath = currentStorageSibling(transcriptPath);
                const { before: currentState } =
                  await this.validateConfinedSource(nativePath);
                return this.compressedReader.withMaterialized(
                  nativePath,
                  async (currentPath) => {
                    const currentIdentity = sourceIdentity(
                      currentPath,
                      completeTranscriptBoundary(
                        currentPath,
                        this.config.maxBytesPerBatch
                      ),
                      this.config.maxBytesPerBatch
                    );
                    if (
                      currentIdentity?.sessionId !== identity.sessionId ||
                      JSON.stringify(currentIdentity.context) !==
                        JSON.stringify(identity.context)
                    )
                      throw new Error("transcript_source_changed");
                    return consume(currentPath);
                  },
                  currentState
                );
              },
              context: identity.context,
              sourceSession: await this.sourceSessionRegistration(
                identity,
                sourceProjectPath,
                sourceProject
              ),
              frontierOffset,
              latestActivityAt,
              ...(sourceProject
                ? {
                    projectId: sourceProject.localProjectId,
                    projectName: sourceProject.displayName,
                    projectFingerprint: sha256(
                      `codex-project:${sourceProject.localProjectId}`
                    )
                  }
                : { projectName: "Unassigned" })
            });
          }
          this.unresolvedHistoricalPaths.delete(transcriptPath);
        }
        if (
          this.activatedAt !== null &&
          baselineFrontier !== undefined &&
          boundary <= (baselineFrontier ?? 0)
        ) {
          return;
        }
        const turnBoundary = transcriptPath.endsWith(".jsonl.zst")
          ? null
          : readCodexTranscriptTurnBoundary(
              { KOED_HOME: this.config.koedHome },
              {
                sourceSessionId: identity.sessionId,
                transcriptPath
              }
            );
        const confirmedTurnBoundary =
          turnBoundary !== null && turnBoundary.sourceOffset <= boundary
            ? turnBoundary
            : undefined;
        if (confirmedTurnBoundary !== undefined) {
          this.scheduleTurnBoundarySettle();
        }
        if (sourceUnchanged && confirmedTurnBoundary === undefined) {
          return;
        }
        if (this.activatedAt === null) {
          return;
        }
        const existingArtifact =
          registeredArtifact === undefined
            ? await lookupArtifact(this.client, identity.sessionId)
            : registeredArtifact;
        if (
          this.config.futureCaptureOnly &&
          existingArtifact &&
          (existingArtifact.providerCursorOffset < (baselineFrontier ?? 0) ||
            existingArtifact.journalStartOffset < (baselineFrontier ?? 0) ||
            existingArtifact.liveStartOffset < (baselineFrontier ?? 0))
        ) {
          throw new Error("codex_source_precedes_capture_consent");
        }
        const sourceStartedAt =
          baselineFrontier === undefined
            ? transcriptSourceStartTime(identity.context)
            : null;
        const startedAfterActivation =
          sourceStartedAt !== null && sourceStartedAt > this.activatedAt;
        if (
          !existingArtifact &&
          startedAfterActivation &&
          !recordedRepository
        ) {
          const sourceAgeMs = Date.now() - sourceStartedAt;
          // SessionStart can finish after the transcript first appears. Let
          // the hook's wake or a periodic scan retry this fresh registration.
          if (
            sourceAgeMs >= 0 &&
            sourceAgeMs < SOURCE_START_CONTEXT_WAIT_MS &&
            !recordedCaptureFolderObservation(source)
          ) {
            return;
          }
        }
        if (
          !existingArtifact &&
          !startedAfterActivation &&
          baselineFrontier === undefined
        ) {
          this.rememberConversationFrontier(
            identity.sessionId,
            readablePath,
            boundary
          );
          // Persist both frontiers together so a replacement can resume by session.
          this.baselineFileFrontiers.set(fileKey, boundary);
          this.persistWatcherState();
          return;
        }
        const liveStartOffset = existingArtifact
          ? existingArtifact.liveStartOffset
          : startedAfterActivation
            ? 0
            : (baselineFrontier ?? boundary);
        const liveStartLine = existingArtifact
          ? existingArtifact.liveStartLine
          : await countTranscriptLines(readablePath, liveStartOffset);
        const historicalSelection = this.historicalObserver?.selectionFor(
          identity.sessionId
        );
        const historicalJournal =
          !this.config.futureCaptureOnly &&
          !existingArtifact &&
          historicalSelection?.frontierOffset === liveStartOffset;
        const result = await ingestCodexTranscriptJournal({
          client: this.client,
          sourceSession: await this.sourceSessionRegistration(
            identity,
            sourceProjectPath,
            sourceProject
          ),
          sourceSessionId: identity.sessionId,
          transcriptPath: readablePath,
          redactedSourceLabel: path.basename(transcriptPath),
          context: identity.context,
          maxBytesPerBatch: this.config.maxBytesPerBatch,
          journalStartOffset: historicalJournal ? 0 : liveStartOffset,
          journalStartLine: historicalJournal ? 0 : liveStartLine,
          liveStartOffset,
          liveStartLine,
          existingArtifact,
          ...(confirmedTurnBoundary !== undefined
            ? {
                turnBoundaryObservedAt: confirmedTurnBoundary.observedAt,
                turnBoundarySourceOffset: confirmedTurnBoundary.sourceOffset
              }
            : {})
        });
        if (confirmedTurnBoundary !== undefined && result.turnBoundaryHandled) {
          acknowledgeCodexTranscriptTurnBoundary(
            { KOED_HOME: this.config.koedHome },
            {
              sourceSessionId: identity.sessionId,
              transcriptPath
            },
            confirmedTurnBoundary.observedAt
          );
        }
        if (!existingArtifact) {
          this.metrics.sourcesRegistered += 1;
          this.baselineFileFrontiers.delete(fileKey);
          this.baselineConversationFrontiers.delete(identity.sessionId);
          this.persistWatcherState();
        }
        this.metrics.bytesAdvanced += result.providerBytesAdvanced;
        if (result.recordsConsumed > 0) {
          this.metrics.batchesIngested += 1;
          this.metrics.recordsIngested += result.recordsConsumed;
        }
        this.updateOpenTurnPoll(transcriptPath, before, result.turnOpen);
        if (
          result.artifact.providerCursorOffset < boundary ||
          result.canonicalCursorOffset < result.artifact.providerCursorOffset
        ) {
          this.scanRequested = true;
        }
        this.rememberSourcePath(
          result.artifact,
          transcriptPath,
          before,
          result.canonicalCursorOffset,
          boundary
        );
      },
      before
    );
  }

  private async validateConfinedSource(transcriptPath: string): Promise<{
    resolvedSource: string;
    before: Stats;
  }> {
    const linkState = await lstat(transcriptPath);
    if (linkState.isSymbolicLink() || !linkState.isFile())
      throw new Error("transcript_source_not_regular_file");
    const resolvedSource = await realpath(transcriptPath);
    let confined = false;
    for (const root of this.config.roots) {
      const resolvedRoot = await realpath(root).catch(() => undefined);
      if (
        resolvedRoot &&
        resolvedRoot !== path.parse(resolvedRoot).root &&
        !containsPath(resolvedRoot, environmentHome(process.env)) &&
        containsPath(resolvedRoot, resolvedSource)
      ) {
        confined = true;
        break;
      }
    }
    if (!confined) throw new Error("transcript_source_outside_roots");
    const before = await stat(transcriptPath);
    if (
      !before.isFile() ||
      before.dev !== linkState.dev ||
      before.ino !== linkState.ino
    )
      throw new Error("transcript_source_changed");
    return { resolvedSource, before };
  }

  private sourceCodexHome(transcriptPath: string): string {
    const configured = this.config.historyMetadata;
    if (!configured) return "";
    if (containsPath(configured.codexHome, transcriptPath))
      return configured.codexHome;
    const root = this.config.roots
      .filter((candidate) => containsPath(candidate, transcriptPath))
      .sort((left, right) => right.length - left.length)[0];
    if (!root) throw new Error("codex_history_home_unmapped");
    // Only native sessions/archived_sessions layouts identify another home.
    // An arbitrary import directory cannot select a current native rollout.
    const relative = path.relative(root, transcriptPath).split(path.sep);
    if (["sessions", "archived_sessions"].includes(relative[0] ?? ""))
      return root;
    let ancestor = root;
    while (ancestor !== path.parse(ancestor).root) {
      if (["sessions", "archived_sessions"].includes(path.basename(ancestor)))
        return path.dirname(ancestor);
      ancestor = path.dirname(ancestor);
    }
    throw new Error("codex_history_home_unmapped");
  }

  private async sourceMetadataReader(
    home: string
  ): Promise<CodexHistoryMetadataReader> {
    if (
      this.historyMetadataReader &&
      (!this.config.historyMetadata ||
        home === this.config.historyMetadata.codexHome)
    )
      return this.historyMetadataReader;
    const existing = this.historyMetadataReaders.get(home);
    if (existing) {
      this.historyMetadataReaders.delete(home);
      this.historyMetadataReaders.set(home, existing);
      return existing;
    }
    const configured = this.config.historyMetadata;
    if (!configured) throw new Error("codex_history_home_unmapped");
    if (this.historyMetadataReaders.size >= 8) {
      const oldest = this.historyMetadataReaders.entries().next().value!;
      this.historyMetadataReaders.delete(oldest[0]);
      await oldest[1].close();
    }
    const env = { ...configured.env };
    if (home !== configured.codexHome) delete env.CODEX_SQLITE_HOME;
    const reader = createCodexHistoryMetadataReader({
      ...configured,
      env,
      codexHome: home
    });
    this.historyMetadataReaders.set(home, reader);
    return reader;
  }

  private async sourceSessionRegistration(
    identity: { sessionId: string; context: TranscriptContext },
    sourceProjectPath: string | undefined,
    sourceProject:
      | (Pick<
          ProjectMetadataV1,
          "localProjectId" | "displayName" | "repository"
        > & { path: { cwd: string; projectRoot: string | null } })
      | null
  ) {
    const sourceTime = repositoryIdentitySchema.safeParse(
      identity.context.transcriptMetadata.sourceTimeRepositoryIdentity
    );
    return {
      externalSessionId: identity.sessionId,
      folderObservation: recordedCaptureFolderObservation({
        sourceKind: "codex",
        externalSessionId: identity.sessionId,
        env: { ...process.env, KOED_HOME: this.config.koedHome }
      }),
      currentFolderObservation: currentCaptureFolderObservation({
        sourceKind: "codex",
        externalSessionId: identity.sessionId,
        env: { ...process.env, KOED_HOME: this.config.koedHome }
      }),
      sourceRuntime: "codex-cli" as const,
      captureMethod: "api" as const,
      cwd: sourceProjectPath,
      repositoryIdentity: await resolveHistoricalCaptureRepositoryIdentity({
        sourceTime: sourceTime.success ? sourceTime.data : null,
        cwd:
          typeof identity.context.transcriptMetadata
            .sourceTimeProjectDirectory === "string"
            ? identity.context.transcriptMetadata.sourceTimeProjectDirectory
            : undefined,
        env: { ...process.env, KOED_HOME: this.config.koedHome },
        source: { sourceKind: "codex", externalSessionId: identity.sessionId }
      }),
      idempotencyKey: sha256(`watcher-session:${identity.sessionId}`),
      metadata: {
        ...identity.context.transcriptMetadata,
        threadKind: identity.context.threadKind,
        ...(identity.context.parentThreadId
          ? { parentThreadId: identity.context.parentThreadId }
          : {}),
        ...(identity.context.parentSessionId
          ? { parentSessionId: identity.context.parentSessionId }
          : {}),
        ...(identity.context.parentExternalSessionId
          ? {
              parentExternalSessionId: identity.context.parentExternalSessionId
            }
          : {}),
        ...(sourceProject
          ? {
              localProjectId: sourceProject.localProjectId,
              projectName: sourceProject.displayName,
              projectPath:
                sourceProject.path.projectRoot ?? sourceProject.path.cwd
            }
          : {}),
        sourceTransport: "transcript",
        sourceAdapterVersion:
          identity.context.transcriptMetadata.history_mode === "paginated"
            ? "codex-transcript-v2"
            : "codex-transcript-v1",
        observedViaTranscript: true
      },
      ...(sourceProject
        ? {
            detectedProjects: [
              {
                id: sourceProject.localProjectId,
                name: sourceProject.displayName,
                path: sourceProject.path.projectRoot ?? sourceProject.path.cwd
              }
            ]
          }
        : {})
    };
  }

  private scheduleTurnBoundarySettle(): void {
    if (this.stopped) return;
    if (this.turnBoundarySettleTimer) {
      clearTimeout(this.turnBoundarySettleTimer);
    }
    this.turnBoundarySettleTimer = setTimeout(() => {
      this.turnBoundarySettleTimer = undefined;
      this.wake();
    }, this.config.turnBoundarySettleMs);
    this.turnBoundarySettleTimer.unref();
  }

  private updateOpenTurnPoll(
    transcriptPath: string,
    file: Stats,
    turnOpen: boolean
  ): void {
    const existing = this.openTurnPolls.get(transcriptPath);
    if (!turnOpen) {
      if (existing?.timer) clearTimeout(existing.timer);
      this.openTurnPolls.delete(transcriptPath);
      return;
    }
    if (existing?.timer) clearTimeout(existing.timer);
    const modifiedAt = file.mtime.toISOString();
    const sourceChanged =
      !existing ||
      existing.size !== file.size ||
      existing.modifiedAt !== modifiedAt;
    const delayMs = sourceChanged
      ? this.config.turnBoundarySettleMs
      : Math.min(existing.delayMs * 2, 5_000);
    const poll: {
      timer?: NodeJS.Timeout;
      delayMs: number;
      size: number;
      modifiedAt: string;
    } = {
      delayMs,
      size: file.size,
      modifiedAt
    };
    const timer = setTimeout(() => {
      const current = this.openTurnPolls.get(transcriptPath);
      if (current?.timer !== timer || this.stopped) return;
      current.timer = undefined;
      this.hintedTranscriptPaths.add(transcriptPath);
      this.requestScan();
    }, delayMs);
    timer.unref();
    poll.timer = timer;
    this.openTurnPolls.set(transcriptPath, poll);
  }

  private sourcePathUnchanged(
    transcriptPath: string,
    file: Stats,
    readableSize = file.size
  ): boolean {
    return [...this.sourcePaths.values()].some(
      (observation) =>
        observation.transcriptPath === transcriptPath &&
        observation.fileKey === `${file.dev}:${file.ino}` &&
        observation.size === file.size &&
        observation.modifiedAt === file.mtime.toISOString() &&
        observation.changeTimeMs === file.ctimeMs &&
        observation.providerCursorOffset >= readableSize &&
        observation.canonicalCursorOffset >= observation.providerCursorOffset
    );
  }

  private rememberBaselineFile(fileKey: string, boundary?: number): void {
    if (this.activatedAt !== null) return;
    const frontier = boundary ?? null;
    if (this.baselineFileFrontiers.get(fileKey) === frontier) return;
    this.baselineFileFrontiers.set(fileKey, frontier);
  }

  private rememberConversationFrontier(
    sessionId: string,
    readablePath: string,
    boundary: number
  ): void {
    if (
      this.baselineConversationFrontiers.get(sessionId)?.frontier === boundary
    )
      return;
    this.baselineConversationFrontiers.set(sessionId, {
      frontier: boundary,
      tailDigest: frontierTailDigest(readablePath, boundary)
    });
  }

  // A plain/compressed replacement has a new file key. Resume from the
  // Conversation's recorded frontier only when the decoded bytes before it match.
  private adoptConversationFrontier(
    fileKey: string,
    sessionId: string,
    readablePath: string,
    boundary: number
  ): number | undefined {
    const recorded = this.baselineConversationFrontiers.get(sessionId);
    if (
      !recorded ||
      boundary < recorded.frontier ||
      frontierTailDigest(readablePath, recorded.frontier) !==
        recorded.tailDigest
    )
      return undefined;
    this.baselineFileFrontiers.set(fileKey, recorded.frontier);
    this.persistWatcherState();
    return recorded.frontier;
  }

  private rememberIdentity(
    transcriptPath: string,
    identity: { sessionId: string; context: TranscriptContext; fileKey: string }
  ): void {
    this.identities.delete(transcriptPath);
    this.identities.set(transcriptPath, identity);
    const maximum = Math.max(this.config.maxFilesPerScan * 10, 100);
    while (this.identities.size > maximum) {
      const oldest = this.identities.keys().next().value;
      if (typeof oldest !== "string") break;
      this.identities.delete(oldest);
    }
  }

  private rememberSourcePath(
    artifact: ConversationSourceArtifact,
    transcriptPath: string,
    file: Stats,
    canonicalCursorOffset?: number,
    completeSourceBoundary = file.size
  ): void {
    const prior = this.sourcePaths.get(artifact.id);
    for (const [id, observation] of this.sourcePaths) {
      if (id === artifact.id || observation.transcriptPath === transcriptPath)
        this.sourcePaths.delete(id);
    }
    this.sourcePaths.set(artifact.id, {
      transcriptPath,
      fileKey: `${file.dev}:${file.ino}`,
      size: file.size,
      modifiedAt: file.mtime.toISOString(),
      changeTimeMs: file.ctimeMs,
      completeSourceBoundary,
      providerCursorOffset: artifact.providerCursorOffset,
      canonicalCursorOffset:
        canonicalCursorOffset ??
        prior?.canonicalCursorOffset ??
        artifact.journalStartOffset
    });
    const maximum = Math.max(this.config.maxFilesPerScan * 10, 100);
    while (this.sourcePaths.size > maximum) {
      const oldest = this.sourcePaths.keys().next().value;
      if (typeof oldest !== "string") break;
      this.sourcePaths.delete(oldest);
    }
  }

  private persistWatcherState(): void {
    persistActivationState(this.config, {
      activatedAt: this.activatedAt,
      baselineFileFrontiers: this.baselineFileFrontiers,
      baselineConversationFrontiers: this.baselineConversationFrontiers
    });
  }

  private recordFailure(error: unknown): void {
    this.failureCount += 1;
    const code = watcherErrorCode(error);
    const backendCode =
      error instanceof MemoryApiError &&
      error.payload &&
      typeof error.payload === "object" &&
      "code" in error.payload &&
      typeof error.payload.code === "string"
        ? error.payload.code
        : undefined;
    this.metrics.lastFailureAt = new Date().toISOString();
    this.metrics.lastErrorCode = code;
    logger.warn(
      { code, ...(backendCode ? { backendCode } : {}) },
      "Codex Transcript Watcher pass failed"
    );
  }

  private writeStatus(): void {
    const statusPath = path.join(
      this.config.koedHome,
      "status",
      "codex-transcript-watcher.json"
    );
    try {
      mkdirSync(path.dirname(statusPath), { recursive: true, mode: 0o700 });
      const temporary = `${statusPath}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(this.metrics)}\n`, {
        mode: 0o600
      });
      renameSync(temporary, statusPath);
    } catch {
      // Status is diagnostic-only and never controls capture correctness.
    }
  }
}

const watcherErrorCode = (error: unknown): string => {
  if (error instanceof MemoryApiError) {
    if (error.status === 409 && /policy/i.test(error.message)) {
      return "capture_policy_blocked";
    }
    return error.status
      ? `memory_api_${error.status}`
      : "memory_api_unavailable";
  }
  if (error instanceof Error && /^[a-z0-9_]+$/.test(error.message)) {
    return error.message;
  }
  if (
    error instanceof Error &&
    /malformed complete JSONL record/.test(error.message)
  ) {
    return "transcript_malformed_record";
  }
  return "watcher_pass_failed";
};

export const startCodexTranscriptWatcher = (
  client: CodexTranscriptWatcherClient = new MemoryApiClient(defaultConfig()),
  config = resolveCodexTranscriptWatcherConfig(),
  historicalObserver?: CodexHistoricalCandidateObserver,
  historyMetadataReader?: CodexHistoryMetadataReader
): CodexTranscriptWatcherHandle => {
  const watcher = new CodexTranscriptWatcher(
    client,
    config,
    historicalObserver,
    historyMetadataReader
  );
  watcher.start();
  return watcher;
};
