import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { ProcessExecutionHandle } from "@koed-labs/mcp-server/process-execution";

const maximumOutputBytes = 64 * 1024;
const commandTimeoutMs = 5000;
const diagnosticError = () =>
  new Error("CONTAINER_SERVICES_PRIVATE_DIAGNOSTICS_FAILED");

export interface PostgresDiagnosticRequest {
  owner: ProcessExecutionHandle;
  dockerBinary: string;
  directory: string;
  imageId: string;
}

/** These source-bearing records are private controller evidence, never metrics. */
export const captureContainerPostgresDiagnostics = async (
  input: PostgresDiagnosticRequest,
  injected: {
    spawn?: (binary: string, args: string[]) => ChildProcessWithoutNullStreams;
  } = {}
): Promise<void> => {
  const collect = async (): Promise<Record<string, unknown>> => {
    // The production handle validates the pinned image and every ownership label.
    const owner = await input.owner.inspect();
    if (!/^[a-f0-9]{64}$/u.test(owner.id)) throw diagnosticError();
    const run = async (
      args: string[]
    ): Promise<{ output: string; truncated: boolean }> => {
      const child = (injected.spawn ?? ((binary, argv) => spawn(binary, argv)))(
        input.dockerBinary,
        args
      );
      let output = Buffer.alloc(0);
      let truncated = false;
      const retain = (chunk: Buffer): void => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        truncated ||= output.length + bytes.length > maximumOutputBytes;
        const combined = Buffer.concat([
          output,
          bytes.subarray(Math.max(0, bytes.length - maximumOutputBytes))
        ]);
        output = combined.subarray(
          Math.max(0, combined.length - maximumOutputBytes)
        );
      };
      child.stdout.on("data", retain);
      child.stderr.on("data", retain);
      child.stdin.end();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, commandTimeoutMs);
      try {
        await new Promise<void>((resolve, reject) => {
          child.once("error", () => reject(diagnosticError()));
          child.once("close", (code) => {
            if (code === 0 && !timedOut) resolve();
            else reject(diagnosticError());
          });
        });
        return { output: output.toString("utf8"), truncated };
      } finally {
        clearTimeout(timer);
      }
    };
    const facts = await run([
      "inspect",
      "--format",
      '{"status":{{json .State.Status}},"running":{{json .State.Running}},"oomKilled":{{json .State.OOMKilled}},"exitCode":{{json .State.ExitCode}},"startedAt":{{json .State.StartedAt}},"finishedAt":{{json .State.FinishedAt}},"memoryBytes":{{json .HostConfig.Memory}},"nanoCpus":{{json .HostConfig.NanoCpus}},"pidsLimit":{{json .HostConfig.PidsLimit}}}',
      owner.id
    ]);
    const rawFacts: unknown = JSON.parse(facts.output);
    if (
      !rawFacts ||
      typeof rawFacts !== "object" ||
      Array.isArray(rawFacts) ||
      facts.truncated
    )
      throw diagnosticError();
    const value = rawFacts as Record<string, unknown>;
    const selectedFacts: Record<string, string | number | boolean | null> = {};
    for (const key of [
      "status",
      "running",
      "oomKilled",
      "exitCode",
      "startedAt",
      "finishedAt",
      "memoryBytes",
      "nanoCpus",
      "pidsLimit"
    ]) {
      const item = value[key];
      if (
        item === null ||
        typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item)) ||
        (typeof item === "string" && item.length <= 128)
      )
        selectedFacts[key] = item;
      else throw diagnosticError();
    }
    const logs = await run(["logs", "--tail", "200", owner.id]);
    const sanitizedLines = logs.output
      .split(/\r?\n/u)
      .filter(
        (line) =>
          /(?:ERROR|FATAL|PANIC|LOG):.*(?:terminated by signal|out of memory|invalid memory alloc request|could not (?:resize shared memory|allocate memory|fork)|reinitializing|database system|aborting|background worker)/u.test(
            line
          ) && !/\b(?:STATEMENT|DETAIL|CONTEXT):/u.test(line)
      )
      .slice(-200)
      .map((line) =>
        line
          .slice(0, 2048)
          .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/giu, "[redacted-url]")
          .replace(/\bBearer\s+[^\s]+/giu, "Bearer [redacted]")
          .replace(
            /\b(?:password|token|secret|api[_-]?key)\s*[=:]\s*[^\s,;]+/giu,
            "[redacted-secret]"
          )
          .replace(/\b[a-f0-9]{48,}\b/giu, "[redacted-hex]")
      );
    const lines: string[] = [];
    let retainedBytes = 0;
    for (const line of [...sanitizedLines].reverse()) {
      const bytes = Buffer.byteLength(line) + 1;
      if (retainedBytes + bytes > maximumOutputBytes) break;
      retainedBytes += bytes;
      lines.unshift(line);
    }
    return {
      availability: "available",
      containerId: owner.id,
      state: selectedFacts,
      logsTruncated: logs.truncated || lines.length !== sanitizedLines.length,
      serverErrorLines: lines
    };
  };
  // A hard container exit can trigger the backend's automatic cleanup before
  // this recorder runs. Retain that limitation without failing owned cleanup.
  const record = await collect().catch(() => ({
    availability: "unavailable",
    reason: "owner_or_container_diagnostics_unavailable"
  }));
  if (
    !path.isAbsolute(input.directory) ||
    path.normalize(input.directory) !== input.directory
  )
    throw diagnosticError();
  await mkdir(input.directory, { mode: 0o700 }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    }
  );
  const directory = await lstat(input.directory);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o777) !== 0o700 ||
    (await realpath(input.directory)) !== input.directory
  )
    throw diagnosticError();
  const file = await open(
    path.join(input.directory, `postgres-${randomUUID()}.json`),
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600
  );
  try {
    await file.writeFile(
      JSON.stringify({
        schemaVersion: "koed-private-postgres-diagnostics-v1",
        classification: "private-controller-evidence-not-for-public-export",
        capturedAt: new Date().toISOString(),
        imageId: input.imageId,
        logTailLimit: 200,
        outputByteLimit: maximumOutputBytes,
        ...record
      })
    );
    await file.sync();
  } finally {
    await file.close();
  }
};
