import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { quotaAffectsModel } from "../benchmark/subscription-admission.js";
import {
  isSubscriptionExhausted,
  emitSubscriptionQuotaEvidence,
  parseSubscriptionQuotaEvidence
} from "../benchmark/subscription-quota.js";
import {
  SubscriptionQuotaExhaustedError,
  isSubscriptionAdmissionBlocked,
  writeSubscriptionPause
} from "./subscription-pause.js";
import {
  assertNoSymlinkComponents,
  readTextFileNoFollow,
  validateArtifactRelativePath,
  writeTextArtifactAtomic
} from "./artifacts.js";
import {
  startHarborLifecycleServer,
  type HarborAttemptKind,
  type HarborLifecycleCallbacks
} from "./harbor-lifecycle.js";

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1_000;
const DEFAULT_MAX_STDOUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const TERMINATION_GRACE_MS = 1_000;
const REQUEST_SCHEMA = "koed-harbor-run-v1";
const RESULT_SCHEMA = "koed-harbor-result-v1";

export type HarborFailureCategory =
  | "invalid-request"
  | "request-artifact"
  | "spawn"
  | "timeout"
  | "cancelled"
  | "output-limit"
  | "process-exit"
  | "lifecycle"
  | "cleanup-unconfirmed"
  | "invalid-output";

export class HarborClientError extends Error {
  override readonly name = "HarborClientError";

  constructor(
    readonly category: HarborFailureCategory,
    message: string,
    options?: ErrorOptions & {
      contractCode?: string;
      nativeDiagnostic?: HarborFailureDiagnostic;
      exitCode?: number | null;
      executionFailure?: HarborExecutionFailure;
    }
  ) {
    super(message, options);
    this.contractCode = options?.contractCode;
    this.nativeDiagnostic = options?.nativeDiagnostic;
    this.exitCode = options?.exitCode;
    this.executionFailure = options?.executionFailure;
  }

  readonly contractCode: string | undefined;
  readonly nativeDiagnostic: HarborFailureDiagnostic | undefined;
  readonly exitCode: number | null | undefined;
  readonly executionFailure: HarborExecutionFailure | undefined;
}

/** Safe execution metadata only; never retain subprocess output or exception text. */
export interface HarborExecutionFailure {
  category: HarborFailureCategory;
  contractCode?: string;
  exitCode?: number | null;
}

const FAILURE_STAGES = [
  "request_setup",
  "native_job",
  "agent",
  "verification",
  "postprocessing",
  "result_publication"
] as const;
const FAILURE_KINDS = [
  "contract",
  "cancelled",
  "type",
  "value",
  "key",
  "attribute",
  "io",
  "internal"
] as const;
export interface HarborFailureDiagnostic {
  schema_version: "koed-harbor-failure-v1";
  stage: (typeof FAILURE_STAGES)[number];
  code: string;
  exception_kind: (typeof FAILURE_KINDS)[number];
  native_metadata_sha256: string | null;
}
export function parseHarborFailureDiagnostic(
  value: unknown
): HarborFailureDiagnostic {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid native failure diagnostic");
  const record = value as Record<string, unknown>;
  const keys = [
    "schema_version",
    "stage",
    "code",
    "exception_kind",
    "native_metadata_sha256"
  ];
  const codes = [
    ...FAILURE_STAGES.map((stage) => `HARBOR_${stage.toUpperCase()}_FAILED`),
    "HARBOR_POST_VERIFIER_FAILURE",
    "HARBOR_AGENT_PHASE_FAILURE",
    "HARBOR_PRE_AGENT_FAILURE",
    "MCP_BRIDGE_READINESS_TOOLS_UNAVAILABLE",
    "MCP_BRIDGE_READINESS_TCP_TIMEOUT",
    "MCP_BRIDGE_READINESS_SHELL_FAILED",
    "MCP_BRIDGE_READINESS_EXEC_FAILED",
    "MCP_BRIDGE_READINESS_EXEC_TIMEOUT",
    "MCP_BRIDGE_READINESS_RESPONSE_INVALID",
    "MCP_BRIDGE_READINESS_CANCELLED",
    "MCP_BRIDGE_READINESS_DIAGNOSTIC_FAILED",
    "CLAUDE_CLEANUP_UNCONFIRMED",
    "REPLAY_TRAJECTORY_CHANGED_AFTER_CAPTURE",
    "UNEXPECTED_CODEX_REASONING_CAPTURE",
    "GPU_TASK_REQUIRES_TASK_HARDWARE_ALL",
    "FROZEN_CAPTURE_LIFECYCLE_INCOMPLETE",
    "FROZEN_CAPTURE_IDENTITY_MISMATCH",
    "FROZEN_CAPTURE_UNAVAILABLE",
    "FROZEN_CAPTURE_DIGEST_MISMATCH",
    "FROZEN_CAPTURE_INVALID_ATIF",
    "FROZEN_CAPTURE_INVALID_TOOL_CALLS",
    "CLAUDE_NATIVE_FLAGS_IDENTITY_MISMATCH",
    "CLAUDE_NATIVE_FLAGS_RENDER_CHANGED",
    "CLAUDE_NATIVE_FLAGS_NOT_RENDERED",
    "CODEX_AUTH_AUTHORITY_IMAGE_USER_UNSUPPORTED"
  ];
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key)) ||
    record.schema_version !== "koed-harbor-failure-v1" ||
    !FAILURE_STAGES.includes(
      record.stage as HarborFailureDiagnostic["stage"]
    ) ||
    !FAILURE_KINDS.includes(
      record.exception_kind as HarborFailureDiagnostic["exception_kind"]
    ) ||
    typeof record.code !== "string" ||
    !codes.includes(record.code) ||
    !(
      record.native_metadata_sha256 === null ||
      (typeof record.native_metadata_sha256 === "string" &&
        /^sha256:[a-f0-9]{64}$/u.test(record.native_metadata_sha256))
    )
  )
    throw new Error("Invalid native failure diagnostic");
  return record as unknown as HarborFailureDiagnostic;
}

const readFailureDiagnostic = async (
  request: HarborRunRequest
): Promise<HarborFailureDiagnostic | undefined> => {
  const relative = `${request.freeze_manifest_path}.failure.json`;
  const file = path.join(
    request.run_root,
    validateArtifactRelativePath(relative)
  );
  let found = false;
  try {
    await assertNoSymlinkComponents(file, request.run_root);
    const stat = await lstat(file);
    found = true;
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    )
      throw new Error("Unsafe native failure diagnostic");
    const diagnostic = parseHarborFailureDiagnostic(
      JSON.parse(await readTextFileNoFollow(file, 65536))
    );
    if (diagnostic.native_metadata_sha256 !== null) {
      const metadataFile = path.join(
        request.run_root,
        `${request.freeze_manifest_path}.native-metadata.json`
      );
      await assertNoSymlinkComponents(metadataFile, request.run_root);
      const metadataStat = await lstat(metadataFile);
      if (
        !metadataStat.isFile() ||
        metadataStat.isSymbolicLink() ||
        (metadataStat.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === "function" &&
          metadataStat.uid !== process.getuid())
      )
        throw new Error("Unsafe native metadata snapshot");
      const raw = await readTextFileNoFollow(metadataFile, 65536);
      if (
        `sha256:${createHash("sha256").update(raw).digest("hex")}` !==
        diagnostic.native_metadata_sha256
      )
        throw new Error("Native metadata digest mismatch");
    }
    return diagnostic;
  } catch (error) {
    if (!found && (error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw new HarborClientError(
      "invalid-output",
      "Native failure diagnostic is invalid",
      { contractCode: "HARBOR_INVALID_FAILURE_DIAGNOSTIC" }
    );
  }
};

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** The exact request accepted by harbor/runner.py. */
interface HarborRunRequestBase {
  schema_version: "koed-harbor-run-v1";
  attempt_kind: HarborAttemptKind;
  task_name: string;
  task_image: string;
  task_hardware?: "cpu-only" | "all";
  job_config: Record<string, JsonValue>;
  corpus_manifest: string;
  run_root: string;
  result_path?: string;
}

export type HarborHarnessPins =
  | {
      harness?: "codex";
      codex_version: string;
      codex_binary_sha256: string;
      codex_code_mode_host_sha256: string;
      claude_version?: never;
      claude_binary_sha256?: never;
    }
  | {
      harness: "claude";
      claude_version: string;
      claude_binary_sha256: string;
      codex_version?: never;
      codex_binary_sha256?: never;
      codex_code_mode_host_sha256?: never;
    };

export type HarborSourceRunRequest = HarborRunRequestBase &
  HarborHarnessPins & {
    attempt_kind: "source";
    freeze_manifest_path: string;
    freeze_trajectory_to: string;
    developer_instructions_sha256?: string;
  };

export type HarborReplayRunRequest = HarborRunRequestBase &
  HarborHarnessPins & {
    attempt_kind: "replay";
    replay_trajectory_path: string;
    freeze_manifest_path: string;
    freeze_trajectory_to?: never;
    developer_instructions_sha256?: string;
  };

export type HarborRunRequest = HarborSourceRunRequest | HarborReplayRunRequest;

interface HarborRunResultBase {
  schema_version: "koed-harbor-result-v1";
  runtime: Record<string, unknown>;
  job_lock_sha256: string;
  result: Record<string, unknown>;
}

export interface HarborSourceRunResult extends HarborRunResultBase {
  freeze_manifest_sha256: string;
}

export interface HarborReplayRunResult extends HarborRunResultBase {
  replay_trajectory_sha256: string;
  freeze_manifest_sha256: string;
}

export type HarborRunResult = HarborSourceRunResult | HarborReplayRunResult;

export interface SubprocessInvocation {
  file: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  terminationGraceMs?: number;
}

export interface SubprocessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  terminationReason?: "timeout" | "cancelled" | "output-limit";
  forcedTermination?: true;
}

export type SubprocessExecutor = (
  invocation: SubprocessInvocation
) => Promise<SubprocessResult>;

const appendBounded = (
  chunks: Buffer[],
  chunk: Buffer,
  currentBytes: number,
  maximumBytes: number
): number => {
  const nextBytes = currentBytes + chunk.byteLength;
  if (nextBytes > maximumBytes) return nextBytes;
  chunks.push(chunk);
  return nextBytes;
};

/** Executes a single binary directly. No shell is involved. */
export const executeSubprocess: SubprocessExecutor = (invocation) =>
  new Promise((resolve, reject) => {
    if (invocation.signal?.aborted) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        terminationReason: "cancelled"
      });
      return;
    }

    const child = spawn(invocation.file, [...invocation.args], {
      cwd: invocation.cwd,
      env: invocation.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let reason: SubprocessResult["terminationReason"];
    let forceKillTimer: NodeJS.Timeout | undefined;
    let forcedTermination = false;

    const terminate = (nextReason: NonNullable<typeof reason>): void => {
      if (reason) return;
      reason = nextReason;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        forcedTermination = true;
        child.kill("SIGKILL");
      }, invocation.terminationGraceMs ?? TERMINATION_GRACE_MS);
      forceKillTimer.unref();
    };
    const timeout = setTimeout(
      () => terminate("timeout"),
      invocation.timeoutMs
    );
    timeout.unref();
    const abort = () => terminate("cancelled");
    invocation.signal?.addEventListener("abort", abort, { once: true });

    child.stdout.on("data", (value: Buffer | string) => {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      stdoutBytes = appendBounded(
        stdout,
        chunk,
        stdoutBytes,
        invocation.maxStdoutBytes
      );
      if (stdoutBytes > invocation.maxStdoutBytes) terminate("output-limit");
    });
    child.stderr.on("data", (value: Buffer | string) => {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      stderrBytes = appendBounded(
        stderr,
        chunk,
        stderrBytes,
        invocation.maxStderrBytes
      );
      if (stderrBytes > invocation.maxStderrBytes) terminate("output-limit");
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      invocation.signal?.removeEventListener("abort", abort);
      reject(error);
    });
    child.once("close", (exitCode, childSignal) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      invocation.signal?.removeEventListener("abort", abort);
      resolve({
        exitCode,
        signal: childSignal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...(reason ? { terminationReason: reason } : {}),
        ...(forcedTermination ? { forcedTermination: true as const } : {})
      });
    });
  });

const secretKey =
  /(?:^|[_-])(api[_-]?key|auth|credential|password|private[_-]?key|secret|token)(?:$|[_-])/iu;
const secretValue =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{12,})/u;

const assertNoSerializedSecrets = (
  value: JsonValue,
  location = "request"
): void => {
  if (typeof value === "string") {
    if (secretValue.test(value)) {
      throw new HarborClientError(
        "invalid-request",
        `Secret-like value is not allowed in ${location}`
      );
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertNoSerializedSecrets(item, `${location}[${index}]`)
    );
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const safeCredentialReference =
      key === "bearer_token_env_var" &&
      typeof item === "string" &&
      /^[A-Z][A-Z0-9_]{0,127}$/u.test(item);
    if (
      secretKey.test(key) &&
      item !== `\${${key}}` &&
      !safeCredentialReference
    ) {
      throw new HarborClientError(
        "invalid-request",
        `Secret-bearing field is not allowed in ${location}`
      );
    }
    assertNoSerializedSecrets(item, `${location}.${key}`);
  }
};

const positiveInteger = (value: number, label: string): number => {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HarborClientError(
      "invalid-request",
      `${label} must be a positive safe integer`
    );
  }
  return value;
};

const validateRunRoot = async (runRoot: string): Promise<string> => {
  if (typeof runRoot !== "string" || !path.isAbsolute(runRoot)) {
    throw new HarborClientError("invalid-request", "run_root must be absolute");
  }
  try {
    await assertNoSymlinkComponents(runRoot);
    const canonical = await realpath(runRoot);
    const metadata = await lstat(runRoot);
    if (canonical !== path.resolve(runRoot) || !metadata.isDirectory()) {
      throw new Error("not a canonical directory");
    }
    return canonical;
  } catch (error) {
    throw new HarborClientError(
      "invalid-request",
      "run_root must be an existing non-symlink directory",
      { cause: error }
    );
  }
};

const validateRequest = async (
  input: HarborRunRequest
): Promise<HarborRunRequest> => {
  if (!input || typeof input !== "object") {
    throw new HarborClientError(
      "invalid-request",
      "Run request must be an object"
    );
  }
  const allowed = new Set([
    "schema_version",
    "attempt_kind",
    "task_name",
    "task_image",
    "task_hardware",
    "job_config",
    "corpus_manifest",
    "run_root",
    "codex_version",
    "codex_binary_sha256",
    "codex_code_mode_host_sha256",
    "harness",
    "claude_version",
    "claude_binary_sha256",
    "freeze_manifest_path",
    "freeze_trajectory_to",
    "replay_trajectory_path",
    "result_path",
    "developer_instructions_sha256"
  ]);
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    throw new HarborClientError(
      "invalid-request",
      "Run request has unknown fields"
    );
  }
  if (input.schema_version !== REQUEST_SCHEMA) {
    throw new HarborClientError(
      "invalid-request",
      "Unsupported run request schema"
    );
  }
  if (
    input.task_hardware !== undefined &&
    input.task_hardware !== "cpu-only" &&
    input.task_hardware !== "all"
  ) {
    throw new HarborClientError(
      "invalid-request",
      "Invalid task hardware policy"
    );
  }
  if (input.attempt_kind !== "source" && input.attempt_kind !== "replay") {
    throw new HarborClientError(
      "invalid-request",
      "attempt_kind must be source or replay"
    );
  }
  if (
    !input.job_config ||
    typeof input.job_config !== "object" ||
    Array.isArray(input.job_config)
  ) {
    throw new HarborClientError(
      "invalid-request",
      "job_config must be an object"
    );
  }
  for (const [value, label] of [
    [input.task_name, "task_name"],
    [input.task_image, "task_image"],
    [input.corpus_manifest, "corpus_manifest"]
  ] as const) {
    if (typeof value !== "string" || !value) {
      throw new HarborClientError(
        "invalid-request",
        `${label} must be a non-empty string`
      );
    }
  }
  if (
    input.harness !== undefined &&
    input.harness !== "codex" &&
    input.harness !== "claude"
  )
    throw new HarborClientError(
      "invalid-request",
      "Unsupported coding harness"
    );
  if (input.harness === "claude") {
    if (
      input.codex_version !== undefined ||
      input.codex_binary_sha256 !== undefined ||
      input.codex_code_mode_host_sha256 !== undefined ||
      !/^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/u.test(input.claude_version) ||
      !/^sha256:[a-f0-9]{64}$/u.test(input.claude_binary_sha256)
    )
      throw new HarborClientError(
        "invalid-request",
        "Claude harness pins are invalid"
      );
  } else {
    if (
      input.claude_version !== undefined ||
      input.claude_binary_sha256 !== undefined
    )
      throw new HarborClientError(
        "invalid-request",
        "Codex cannot receive Claude pins"
      );
    if (!/^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/u.test(input.codex_version)) {
      throw new HarborClientError(
        "invalid-request",
        "codex_version is invalid"
      );
    }
    if (!/^sha256:[a-f0-9]{64}$/u.test(input.codex_binary_sha256)) {
      throw new HarborClientError(
        "invalid-request",
        "codex_binary_sha256 is invalid"
      );
    }
    if (!/^sha256:[a-f0-9]{64}$/u.test(input.codex_code_mode_host_sha256)) {
      throw new HarborClientError(
        "invalid-request",
        "codex_code_mode_host_sha256 is invalid"
      );
    }
  }
  const runRoot = await validateRunRoot(input.run_root);
  try {
    if (input.attempt_kind === "source") {
      if (!input.freeze_manifest_path || !input.freeze_trajectory_to) {
        throw new Error("source freeze outputs are required");
      }
      validateArtifactRelativePath(input.freeze_manifest_path);
      validateArtifactRelativePath(input.freeze_trajectory_to);
      if (Object.hasOwn(input, "replay_trajectory_path")) {
        throw new Error("source replay trajectory output is forbidden");
      }
      if (
        input.developer_instructions_sha256 !== undefined &&
        !/^[a-f0-9]{64}$/u.test(input.developer_instructions_sha256)
      ) {
        throw new Error("source developer-instruction digest is invalid");
      }
    } else {
      if (Object.hasOwn(input, "freeze_trajectory_to"))
        throw new Error("replay source trajectory output is forbidden");
      if (!input.freeze_manifest_path)
        throw new Error("replay freeze manifest is required");
      if (!input.replay_trajectory_path) {
        throw new Error("replay trajectory output is required");
      }
      if (
        input.developer_instructions_sha256 !== undefined &&
        !/^[a-f0-9]{64}$/u.test(input.developer_instructions_sha256)
      ) {
        throw new Error("replay developer-instruction digest is invalid");
      }
      validateArtifactRelativePath(input.freeze_manifest_path);
      validateArtifactRelativePath(input.replay_trajectory_path);
    }
    if (input.result_path !== undefined)
      validateArtifactRelativePath(input.result_path);
  } catch (error) {
    throw new HarborClientError(
      "invalid-request",
      "Harbor output paths must be safe run-root-relative artifact paths",
      { cause: error }
    );
  }
  assertNoSerializedSecrets(input.job_config);
  const common = {
    schema_version: REQUEST_SCHEMA,
    task_name: input.task_name,
    task_image: input.task_image,
    ...(input.task_hardware !== undefined
      ? { task_hardware: input.task_hardware }
      : {}),
    job_config: input.job_config,
    corpus_manifest: input.corpus_manifest,
    run_root: runRoot,
    ...(input.harness === "claude"
      ? {
          harness: "claude" as const,
          claude_version: input.claude_version,
          claude_binary_sha256: input.claude_binary_sha256
        }
      : {
          ...(input.harness ? { harness: input.harness } : {}),
          codex_version: input.codex_version,
          codex_binary_sha256: input.codex_binary_sha256,
          codex_code_mode_host_sha256: input.codex_code_mode_host_sha256
        }),
    ...(input.result_path !== undefined
      ? { result_path: input.result_path }
      : {})
  } as const;
  return input.attempt_kind === "source"
    ? {
        ...common,
        attempt_kind: "source",
        freeze_manifest_path: input.freeze_manifest_path,
        freeze_trajectory_to: input.freeze_trajectory_to,
        ...(input.developer_instructions_sha256
          ? {
              developer_instructions_sha256: input.developer_instructions_sha256
            }
          : {})
      }
    : {
        ...common,
        attempt_kind: "replay",
        freeze_manifest_path: input.freeze_manifest_path,
        replay_trajectory_path: input.replay_trajectory_path,
        ...(input.developer_instructions_sha256
          ? {
              developer_instructions_sha256: input.developer_instructions_sha256
            }
          : {})
      };
};

const parseResult = (
  stdout: string,
  attemptKind: HarborAttemptKind
): HarborRunResult => {
  const withoutFinalNewline = stdout.endsWith("\r\n")
    ? stdout.slice(0, -2)
    : stdout.endsWith("\n")
      ? stdout.slice(0, -1)
      : stdout;
  if (!withoutFinalNewline || /[\r\n]/u.test(withoutFinalNewline)) {
    throw new HarborClientError(
      "invalid-output",
      "Harbor runner stdout must contain exactly one JSON line"
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutFinalNewline);
  } catch (error) {
    throw new HarborClientError(
      "invalid-output",
      "Harbor runner emitted invalid JSON",
      {
        cause: error
      }
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as { schema_version?: unknown }).schema_version !== RESULT_SCHEMA ||
    Object.keys(parsed).length !== (attemptKind === "source" ? 5 : 6) ||
    !Object.hasOwn(parsed, "runtime") ||
    !Object.hasOwn(parsed, "job_lock_sha256") ||
    !Object.hasOwn(parsed, "freeze_manifest_sha256") ||
    (attemptKind === "replay") !==
      Object.hasOwn(parsed, "replay_trajectory_sha256") ||
    !Object.hasOwn(parsed, "result") ||
    typeof (parsed as { job_lock_sha256?: unknown }).job_lock_sha256 !==
      "string" ||
    typeof (parsed as { freeze_manifest_sha256?: unknown })
      .freeze_manifest_sha256 !== "string" ||
    (attemptKind === "replay" &&
      typeof (parsed as { replay_trajectory_sha256?: unknown })
        .replay_trajectory_sha256 !== "string") ||
    !(parsed as { runtime?: unknown }).runtime ||
    typeof (parsed as { runtime?: unknown }).runtime !== "object" ||
    Array.isArray((parsed as { runtime?: unknown }).runtime) ||
    !(parsed as { result?: unknown }).result ||
    typeof (parsed as { result?: unknown }).result !== "object" ||
    Array.isArray((parsed as { result?: unknown }).result)
  ) {
    throw new HarborClientError(
      "invalid-output",
      "Harbor runner emitted an invalid result object"
    );
  }
  return parsed as HarborRunResult;
};

const readPersistedResult = async (
  request: HarborRunRequest
): Promise<HarborRunResult> => {
  if (!request.result_path)
    throw new HarborClientError(
      "invalid-output",
      "Harbor runner did not persist its completed result"
    );
  const resultPath = path.join(request.run_root, request.result_path);
  try {
    await assertNoSymlinkComponents(resultPath, request.run_root);
    return parseResult(
      `${JSON.stringify(JSON.parse(await readFile(resultPath, "utf8")))}\n`,
      request.attempt_kind
    );
  } catch (error) {
    if (error instanceof HarborClientError) throw error;
    throw new HarborClientError(
      "invalid-output",
      "Harbor runner persisted an invalid completed result",
      { cause: error }
    );
  }
};

export interface HarborClientOptions {
  executor?: SubprocessExecutor;
  harborProject?: string;
  uvExecutable?: string;
  environment?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  requestId?: () => string;
  lifecycle?: HarborLifecycleCallbacks;
  lifecycleEventTimeoutMs?: number;
  /** Native teardown budget, separate from the agent/verifier execution deadline. */
  terminationGraceMs?: number;
}

const inheritedEnvironmentNames = [
  "HOME",
  "KOED_BENCHMARK_DOCKER_RUN_LABEL",
  "KOED_BENCHMARK_PRIVATE_TEMP",
  "KOED_EXPERIENCE_REPLAY_TASK_CACHE_DIR",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "PATH",
  "SHELL",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "XDG_CACHE_HOME"
] as const;

const minimalHostEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    inheritedEnvironmentNames.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    })
  );

const cleanupBarrierExists = async (
  parent: string | undefined
): Promise<boolean> => {
  if (!parent) return false;
  if (!path.isAbsolute(parent))
    throw new HarborClientError(
      "invalid-request",
      "Private temporary parent must be absolute"
    );
  try {
    await lstat(path.join(parent, "cleanup-required"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new HarborClientError(
      "cleanup-unconfirmed",
      "Native cleanup barrier cannot be inspected",
      { cause: error }
    );
  }
};

const privateTempParent = async (
  configured: string | undefined
): Promise<string> => {
  const parent = configured ?? os.tmpdir();
  if (!path.isAbsolute(parent))
    throw new HarborClientError(
      "invalid-request",
      "Private temporary parent must be absolute"
    );
  await assertNoSymlinkComponents(path.dirname(parent));
  if (configured) {
    try {
      await mkdir(parent, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  await assertNoSymlinkComponents(parent);
  const info = await lstat(parent);
  if (
    !info.isDirectory() ||
    (configured &&
      ((info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())))
  )
    throw new HarborClientError(
      "invalid-request",
      "Configured private temporary parent must be an owned 0700 directory"
    );
  return parent;
};

/** Process exit alone does not prove that Docker has stopped writing mounted native logs. */
const reconcilePrivateWorkspace = async (
  root: string,
  barrierParent?: string,
  executionFailure?: HarborExecutionFailure
): Promise<void> => {
  try {
    await assertNoSymlinkComponents(root);
    const directory = await lstat(root);
    if (
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (process.getuid && directory.uid !== process.getuid())
    )
      throw new Error("Private native workspace ownership changed");
    const markerPath = path.join(root, "cleanup.json");
    const info = await lstat(markerPath);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 4_096 ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error("Invalid cleanup confirmation file");
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      Object.keys(marker).sort().join(",") !==
        "environments_stopped,private_jobs_removed,schema_version" ||
      marker.schema_version !== "koed-harbor-cleanup-v1" ||
      marker.environments_stopped !== true ||
      typeof marker.private_jobs_removed !== "boolean"
    )
      throw new Error("Native environment stop is unconfirmed");
    await rm(root, { recursive: true, force: true });
  } catch (cause) {
    if (barrierParent) {
      try {
        await writeFile(
          path.join(barrierParent, "cleanup-required"),
          `${JSON.stringify({ schema_version: "koed-harbor-cleanup-required-v1", quarantined_directory: root, ...(executionFailure ? { executionFailure } : {}) })}\n`,
          { flag: "wx", mode: 0o600 }
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST")
          throw new HarborClientError(
            "cleanup-unconfirmed",
            `Native cleanup is unconfirmed; quarantine retained at ${root}; cleanup barrier could not be persisted`,
            { cause: error, ...(executionFailure ? { executionFailure } : {}) }
          );
      }
    }
    throw new HarborClientError(
      "cleanup-unconfirmed",
      `Native environment cleanup is unconfirmed; quarantine retained at ${root}; Operator reconciliation is required`,
      { cause, ...(executionFailure ? { executionFailure } : {}) }
    );
  }
};

const defaultHarborProject = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/experience-replay/harbor"
);

export class HarborClient {
  private readonly executor: SubprocessExecutor;
  private readonly harborProject: string;
  private readonly uvExecutable: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly maxStdoutBytes: number;
  private readonly maxStderrBytes: number;
  private readonly requestId: () => string;
  private readonly lifecycle: HarborLifecycleCallbacks;
  private readonly lifecycleEventTimeoutMs?: number;
  private readonly terminationGraceMs: number;

  constructor(options: HarborClientOptions = {}) {
    this.executor = options.executor ?? executeSubprocess;
    this.harborProject = path.resolve(
      options.harborProject ?? defaultHarborProject
    );
    this.uvExecutable = options.uvExecutable ?? "uv";
    // Credentials needed by Codex/Harbor must be supplied explicitly for the
    // trial. Never inherit the operator's unrelated environment wholesale.
    this.environment = {
      ...minimalHostEnvironment(),
      ...options.environment
    };
    this.timeoutMs = positiveInteger(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      "timeoutMs"
    );
    this.maxStdoutBytes = positiveInteger(
      options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
      "maxStdoutBytes"
    );
    this.maxStderrBytes = positiveInteger(
      options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
      "maxStderrBytes"
    );
    this.requestId = options.requestId ?? randomUUID;
    this.lifecycle = options.lifecycle ?? {};
    this.lifecycleEventTimeoutMs = options.lifecycleEventTimeoutMs;
    this.terminationGraceMs = positiveInteger(
      options.terminationGraceMs ?? 61_000,
      "terminationGraceMs"
    );
    if (this.terminationGraceMs < 2_000 || this.terminationGraceMs > 301_000)
      throw new HarborClientError(
        "invalid-request",
        "terminationGraceMs must be between 2000 and 301000"
      );
  }

  async run(
    input: HarborRunRequest,
    signal?: AbortSignal
  ): Promise<HarborRunResult> {
    if (
      await cleanupBarrierExists(this.environment.KOED_BENCHMARK_PRIVATE_TEMP)
    )
      throw new HarborClientError(
        "cleanup-unconfirmed",
        "Native cleanup requires Operator reconciliation before another Harbor environment can start"
      );
    const request = await validateRequest(input);
    if (signal?.aborted) {
      throw new HarborClientError("cancelled", "Harbor run was cancelled");
    }
    const id = this.requestId();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id)) {
      throw new HarborClientError(
        "invalid-request",
        "requestId returned an unsafe value"
      );
    }
    const requestRelativePath = validateArtifactRelativePath(
      `.harbor-requests/${id}.json`
    );
    const requestPath = path.join(request.run_root, requestRelativePath);
    const lifecycle = await startHarborLifecycleServer({
      attemptKind: request.attempt_kind,
      callbacks: this.lifecycle,
      ...(this.lifecycleEventTimeoutMs !== undefined
        ? { eventTimeoutMs: this.lifecycleEventTimeoutMs }
        : {})
    });
    let privateRoot: string | undefined;
    let executionAttempted = false;
    let completed = false;
    let executionFailure: HarborExecutionFailure | undefined;
    try {
      let wireRequest:
        | HarborRunRequest
        | (HarborRunRequest & {
            private_jobs_directory: string;
            cleanup_status_path: string;
            teardown_timeout_seconds: number;
          }) = request;
      if (
        request.harness === "claude" ||
        this.environment.KOED_BENCHMARK_CODEX_AUTHORITY_FILE
      ) {
        const parent = await privateTempParent(
          this.environment.KOED_BENCHMARK_PRIVATE_TEMP
        );
        const retained = await realpath(request.run_root);
        const contains = (outer: string, inner: string): boolean => {
          const relative = path.relative(outer, inner);
          return (
            relative === "" ||
            (relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative))
          );
        };
        privateRoot = await mkdtemp(path.join(parent, "koed-harbor-private-"));
        if (
          contains(privateRoot, retained) ||
          contains(retained, privateRoot)
        ) {
          await rmdir(privateRoot);
          privateRoot = undefined;
          throw new HarborClientError(
            "invalid-request",
            "Private Harbor temporary parent overlaps retained run output"
          );
        }
        await chmod(privateRoot, 0o700);
        const jobs = path.join(privateRoot, "private-jobs");
        await mkdir(jobs, { mode: 0o700 });
        wireRequest = {
          ...request,
          private_jobs_directory: jobs,
          cleanup_status_path: path.join(privateRoot, "cleanup.json"),
          teardown_timeout_seconds: Math.floor(
            (this.terminationGraceMs - 1_000) / 1_000
          )
        };
      }
      try {
        await writeTextArtifactAtomic(
          request.run_root,
          requestRelativePath,
          `${JSON.stringify(wireRequest)}\n`
        );
      } catch (error) {
        throw new HarborClientError(
          "request-artifact",
          "Unable to create Harbor request artifact",
          { cause: error }
        );
      }
      let execution: SubprocessResult;
      try {
        executionAttempted = true;
        execution = await this.executor({
          file: this.uvExecutable,
          args: [
            "run",
            "--locked",
            "--project",
            this.harborProject,
            "python",
            "runner.py",
            "run",
            "--request",
            requestPath
          ],
          cwd: this.harborProject,
          env: { ...this.environment, ...lifecycle.processEnvironment },
          timeoutMs: this.timeoutMs,
          terminationGraceMs: this.terminationGraceMs,
          ...(signal ? { signal } : {}),
          maxStdoutBytes: this.maxStdoutBytes,
          maxStderrBytes: this.maxStderrBytes
        });
      } catch (error) {
        throw new HarborClientError(
          "spawn",
          "Unable to start the Harbor runner",
          {
            cause: error
          }
        );
      }
      // The sanitized sidecar survives private job cleanup on both success and failure.
      let quotaEvidence: unknown;
      try {
        const quotaPath = path.join(
          request.run_root,
          `${request.freeze_manifest_path}.quota.json`
        );
        await assertNoSymlinkComponents(quotaPath, request.run_root);
        quotaEvidence = JSON.parse(
          await readTextFileNoFollow(quotaPath, 65536)
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (quotaEvidence !== undefined) {
        const signals = parseSubscriptionQuotaEvidence(quotaEvidence);
        emitSubscriptionQuotaEvidence(signals);
        const agents = request.job_config.agents;
        const agent =
          Array.isArray(agents) && agents.length === 1 ? agents[0] : undefined;
        const modelName =
          agent &&
          typeof agent === "object" &&
          !Array.isArray(agent) &&
          typeof agent.model_name === "string"
            ? agent.model_name
            : undefined;
        const applicableSignals = signals.filter((signal) =>
          quotaAffectsModel(signal, modelName)
        );
        const exhausted =
          applicableSignals.find(
            (signal) => signal.kind === "subscription_exhausted"
          ) ??
          applicableSignals.find(isSubscriptionExhausted) ??
          applicableSignals.find((signal) =>
            isSubscriptionAdmissionBlocked(signal)
          );
        if (exhausted) {
          await writeSubscriptionPause(request.run_root, exhausted);
          if (
            exhausted.kind === "subscription_exhausted" &&
            (execution.exitCode !== 0 || execution.terminationReason)
          )
            throw new SubscriptionQuotaExhaustedError(exhausted);
        }
      }
      if (
        Buffer.byteLength(execution.stdout) > this.maxStdoutBytes ||
        Buffer.byteLength(execution.stderr) > this.maxStderrBytes
      ) {
        throw new HarborClientError(
          "output-limit",
          "Harbor runner exceeded an output limit"
        );
      }
      if (execution.terminationReason) {
        const messages = {
          timeout: "Harbor runner exceeded its timeout",
          cancelled: "Harbor run was cancelled",
          "output-limit": "Harbor runner exceeded an output limit"
        } as const;
        throw new HarborClientError(
          execution.terminationReason,
          messages[execution.terminationReason]
        );
      }
      if (execution.exitCode !== 0) {
        const nativeDiagnostic = await readFailureDiagnostic(request);
        const contractCode =
          nativeDiagnostic?.code ??
          execution.stderr
            .split(/\r?\n/u)
            .map(
              (line) =>
                line.match(
                  /^experience-replay Harbor contract error \(([A-Z][A-Z0-9_]{0,127})\)$/u
                )?.[1]
            )
            .find((value): value is string => value !== undefined);
        throw new HarborClientError(
          "process-exit",
          `Harbor runner exited unsuccessfully (code ${execution.exitCode ?? "null"}, signal ${execution.signal ?? "none"})${contractCode ? `: ${contractCode}` : ""}`,
          {
            exitCode: execution.exitCode,
            ...(contractCode ? { contractCode } : {}),
            ...(nativeDiagnostic ? { nativeDiagnostic } : {})
          }
        );
      }
      try {
        lifecycle.assertComplete();
      } catch (error) {
        throw new HarborClientError(
          "lifecycle",
          "Harbor runner did not complete its acknowledged lifecycle",
          { cause: error }
        );
      }
      let result: HarborRunResult;
      try {
        result = parseResult(execution.stdout, request.attempt_kind);
      } catch (error) {
        if (!(error instanceof HarborClientError)) throw error;
        result = await readPersistedResult(request);
      }
      completed = true;
      return result;
    } catch (error) {
      if (error instanceof HarborClientError)
        executionFailure = {
          category: error.category,
          ...(error.contractCode ? { contractCode: error.contractCode } : {}),
          ...(error.exitCode !== undefined ? { exitCode: error.exitCode } : {})
        };
      throw error;
    } finally {
      await lifecycle.close();
      if (privateRoot) {
        if (!executionAttempted)
          await rm(privateRoot, { recursive: true, force: true });
        else
          await reconcilePrivateWorkspace(
            privateRoot,
            this.environment.KOED_BENCHMARK_PRIVATE_TEMP,
            executionFailure
          );
      }
      if (completed) {
        try {
          await unlink(requestPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            // A failed cleanup must not replace the categorized execution failure.
          }
        }
      }
    }
  }
}

export const runHarborRequest = async (
  request: HarborRunRequest,
  options: HarborClientOptions & { signal?: AbortSignal } = {}
): Promise<HarborRunResult> => {
  const { signal, ...clientOptions } = options;
  return new HarborClient(clientOptions).run(request, signal);
};
