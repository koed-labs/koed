import { open } from "node:fs/promises";
import path from "node:path";
import { writeTextArtifactAtomic } from "./artifacts.js";

const operationalMessages = new Set([
  "Experience Replay execution and cleanup failed",
  "Benchmark database connection was lost",
  "Connection terminated unexpectedly",
  "Connection terminated",
  "Client has encountered a connection error and is not queryable",
  "Query read timeout",
  "out of memory",
  "canceling statement due to statement timeout",
  "terminating connection due to administrator command",
  "terminating connection due to crash of another server process",
  "Failed to remove benchmark databases",
  "Local product cleanup failed",
  "Experience Replay dependency teardown failed",
  "Resource teardown and cleanup receipt persistence failed",
  "Resource teardown and run-lease release failed",
  "Failure evidence persistence and resource teardown failed",
  "Failed to persist preparation failure evidence",
  "Failed to persist private failure diagnostics",
  "Experience Replay execution and controlled cleanup failed",
  "Controlled TB4 cleanup requires reconciliation; coding authority retained",
  "CONTAINER_SERVICES_DATABASE_ARCHIVE_FAILED"
]);
const errorNames = new Set([
  "Error",
  "AggregateError",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AbortError",
  "TimeoutError",
  "DatabaseError",
  "error"
]);
const systemCodes = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOMEM",
  "ENOSPC",
  "EACCES",
  "EPERM",
  "ENOENT",
  "EEXIST",
  "EISDIR",
  "ENOTDIR",
  "EIO",
  "ABORT_ERR",
  "ERR_STREAM_PREMATURE_CLOSE",
  "CLEANUP_UNCONFIRMED",
  "PROCESS_ADMISSION_UNCONFIRMED",
  "STARTUP_FAILED"
]);
const postgresClasses = new Set([
  "00",
  "01",
  "02",
  "03",
  "08",
  "09",
  "0A",
  "0B",
  "0F",
  "0L",
  "0P",
  "0Z",
  "20",
  "21",
  "22",
  "23",
  "24",
  "25",
  "26",
  "27",
  "28",
  "2B",
  "2D",
  "2F",
  "34",
  "38",
  "39",
  "3B",
  "3D",
  "3F",
  "40",
  "42",
  "44",
  "53",
  "54",
  "55",
  "57",
  "58",
  "72",
  "F0",
  "HV",
  "P0",
  "XX"
]);
const references = new WeakMap<object, string>();

export interface FailureDiagnostic {
  type: "error" | "non_error" | "circular" | "truncated";
  name?: string;
  message?: string;
  code?: string;
  cause?: FailureDiagnostic;
  errors?: FailureDiagnostic[];
}

// Read data properties only: diagnostics must never invoke arbitrary getters.
const data = (value: object, key: string): unknown =>
  Object.getOwnPropertyDescriptor(value, key)?.value as unknown;

export const failureDiagnostic = (error: unknown): FailureDiagnostic => {
  const seen = new WeakSet<object>();
  let nodes = 0;
  const visit = (value: unknown, depth: number): FailureDiagnostic => {
    if (depth > 6 || nodes >= 32) return { type: "truncated" };
    nodes += 1;
    if (!(value instanceof Error)) return { type: "non_error" };
    if (seen.has(value)) return { type: "circular" };
    seen.add(value);
    const suppliedName = data(value, "name");
    const name =
      typeof suppliedName === "string" && errorNames.has(suppliedName)
        ? suppliedName
        : value instanceof AggregateError
          ? "AggregateError"
          : value instanceof TypeError
            ? "TypeError"
            : value instanceof RangeError
              ? "RangeError"
              : value instanceof SyntaxError
                ? "SyntaxError"
                : "Error";
    const message = data(value, "message");
    const code = data(value, "code");
    const cause = data(value, "cause");
    const children =
      value instanceof AggregateError ? data(value, "errors") : undefined;
    return {
      type: "error",
      name,
      message:
        typeof message === "string" && operationalMessages.has(message)
          ? message
          : "[redacted]",
      ...(typeof code === "string" &&
      (systemCodes.has(code) ||
        (/^[0-9A-Z]{5}$/u.test(code) && postgresClasses.has(code.slice(0, 2))))
        ? { code }
        : {}),
      ...(cause !== undefined ? { cause: visit(cause, depth + 1) } : {}),
      ...(Array.isArray(children)
        ? {
            errors: [
              ...children
                .slice(0, 8)
                .map((child: unknown) => visit(child, depth + 1)),
              ...(children.length > 8 ? [{ type: "truncated" as const }] : [])
            ]
          }
        : {})
    };
  };
  return visit(error, 0);
};

export const rememberFailureDiagnostic = (
  error: unknown,
  artifactPath: string
): void => {
  if (
    typeof error === "object" &&
    error !== null &&
    /^diagnostics\/failures\/attempt-[0-9]+(?:-primary)?\.json$/u.test(
      artifactPath
    )
  )
    references.set(error, artifactPath);
};

export const persistFailureDiagnostic = async (
  runRoot: string,
  artifactPath: string,
  value: unknown
): Promise<void> => {
  await writeTextArtifactAtomic(
    runRoot,
    artifactPath,
    `${JSON.stringify(value, null, 2)}\n`
  );
  for (const directory of [
    path.dirname(path.join(runRoot, artifactPath)),
    path.join(runRoot, "diagnostics"),
    runRoot
  ]) {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
};

export const withFailurePreservingCleanup = async <T>(
  operation: () => Promise<T>,
  cleanup: () => Promise<unknown>
): Promise<T> => {
  let primary: unknown;
  let failed = false;
  let result: T | undefined;
  try {
    result = await operation();
  } catch (error) {
    failed = true;
    primary = error;
  }
  try {
    await cleanup();
  } catch (cleanupError) {
    if (!failed) throw cleanupError;
    const combined = new AggregateError(
      [primary, cleanupError],
      "Experience Replay execution and controlled cleanup failed",
      { cause: primary }
    );
    if (typeof primary === "object" && primary !== null) {
      const artifact = references.get(primary);
      if (artifact) rememberFailureDiagnostic(combined, artifact);
    }
    throw combined;
  }
  if (failed) throw primary;
  return result as T;
};

export const renderFailureDiagnostic = (error: unknown): string => {
  const tree = failureDiagnostic(error);
  const labels: string[] = [];
  const walk = (node: FailureDiagnostic): void => {
    if (node.type === "error")
      labels.push(
        `${node.name}${node.code ? ` code=${node.code}` : ""}: ${node.message}`
      );
    else labels.push(`[${node.type}]`);
    if (node.cause) walk(node.cause);
    node.errors?.forEach(walk);
  };
  walk(tree);
  const artifact =
    typeof error === "object" && error !== null
      ? references.get(error)
      : undefined;
  return `${labels.join("; ").slice(0, 2048)}${artifact ? `; diagnostics=${artifact}` : ""}`;
};
