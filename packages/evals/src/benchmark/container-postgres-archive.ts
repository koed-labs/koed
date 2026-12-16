import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ProcessExecutionHandle } from "@koed-labs/mcp-server/process-execution";

export interface ContainerDatabaseArchive {
  exportDatabase(input: {
    databaseName: string;
    path: string;
    signal?: AbortSignal;
  }): Promise<void>;
  importDatabase(input: {
    databaseName: string;
    path: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

const maximumArchiveBytes = 8 * 1024 ** 3;
const archiveError = () =>
  new Error("CONTAINER_SERVICES_DATABASE_ARCHIVE_FAILED");

/** The owner inspection verifies the pinned image and run/service labels. */
export const createContainerDatabaseArchive = (input: {
  dockerBinary: string;
  owner: ProcessExecutionHandle;
  isClosed(): boolean;
  closeOwner(): Promise<unknown>;
  signal: AbortSignal;
  spawn?: (binary: string, args: string[]) => ChildProcessWithoutNullStreams;
}): ContainerDatabaseArchive => {
  const transfer = async (
    operation: "export" | "import",
    request: { databaseName: string; path: string; signal?: AbortSignal }
  ): Promise<void> => {
    let file: Awaited<ReturnType<typeof open>> | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    let exporting = false;
    let writing: Promise<void> | undefined;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 10 * 60_000);
    timer.unref();
    input.signal.addEventListener("abort", abort, { once: true });
    request.signal?.addEventListener("abort", abort, { once: true });
    try {
      if (
        input.isClosed() ||
        input.signal.aborted ||
        request.signal?.aborted ||
        !/^[a-z][a-z0-9_]{0,62}$/u.test(request.databaseName) ||
        !path.isAbsolute(request.path) ||
        path.normalize(request.path) !== request.path ||
        /[\0\r\n]/u.test(request.path)
      )
        throw archiveError();
      const before = await lstat(request.path);
      if (
        !before.isFile() ||
        before.isSymbolicLink() ||
        before.nlink !== 1 ||
        before.uid !== process.getuid?.() ||
        (before.mode & 0o077) !== 0 ||
        before.size > maximumArchiveBytes ||
        (await realpath(request.path)) !== request.path
      )
        throw archiveError();
      file = await open(
        request.path,
        constants.O_NOFOLLOW |
          (operation === "export" ? constants.O_WRONLY : constants.O_RDONLY)
      );
      const opened = await file.stat();
      if (opened.dev !== before.dev || opened.ino !== before.ino)
        throw archiveError();
      const state = await input.owner.inspect();
      if (
        !state.running ||
        !/^[a-f0-9]{64}$/u.test(state.id) ||
        input.isClosed() ||
        input.signal.aborted ||
        request.signal?.aborted
      )
        throw archiveError();
      controller.signal.throwIfAborted();
      if (operation === "export") {
        exporting = true;
        await file.truncate(0);
      }
      const args = ["exec", "--interactive", state.id];
      args.push(
        operation === "export"
          ? "/usr/lib/postgresql/17/bin/pg_dump"
          : "/usr/lib/postgresql/17/bin/pg_restore",
        "--host=/var/run/postgresql",
        "--username=koed_eval",
        "--no-password",
        "--no-owner",
        "--no-acl",
        `--dbname=${request.databaseName}`,
        ...(operation === "export" ? ["--format=custom"] : ["--exit-on-error"])
      );
      controller.signal.throwIfAborted();
      child = (input.spawn ?? ((binary, argv) => spawn(binary, argv)))(
        input.dockerBinary,
        args
      );
      const running = child;
      const terminate = () => running.kill("SIGKILL");
      controller.signal.addEventListener("abort", terminate, { once: true });
      const terminal = new Promise<void>((resolve, reject) => {
        running.once("error", () => reject(archiveError()));
        running.once("close", (code) =>
          code === 0 ? resolve() : reject(archiveError())
        );
      });
      // Never buffer or disclose PostgreSQL diagnostics, which may contain data.
      running.stderr.resume();
      let bytes = 0;
      const bound = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          callback(bytes > maximumArchiveBytes ? archiveError() : null, chunk);
        }
      });
      let streaming: Promise<void> | undefined;
      try {
        if (operation === "export") {
          running.stdin.end();
          streaming = pipeline(
            running.stdout,
            bound,
            new Writable({
              write(chunk: Buffer, _encoding, callback) {
                writing = file!.writeFile(chunk);
                void writing.then(
                  () => callback(),
                  () => callback(archiveError())
                );
              }
            }),
            { signal: controller.signal }
          );
          await Promise.all([terminal, streaming]);
          if (bytes === 0) throw archiveError();
          await file.sync();
        } else {
          running.stdout.resume();
          streaming = pipeline(
            file.createReadStream({ autoClose: false, emitClose: false }),
            bound,
            running.stdin,
            { signal: controller.signal }
          );
          await Promise.all([terminal, streaming]);
        }
        controller.signal.throwIfAborted();
      } catch (error) {
        controller.abort();
        await streaming?.catch(() => undefined);
        throw error;
      } finally {
        controller.signal.removeEventListener("abort", terminate);
      }
    } catch {
      if (child) {
        child.kill("SIGKILL");
        // Killing docker exec alone cannot attest termination of its server tool.
        await input.closeOwner().catch(() => undefined);
      }
      await writing?.catch(() => undefined);
      if (exporting) await file?.truncate(0).catch(() => undefined);
      throw archiveError();
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", abort);
      request.signal?.removeEventListener("abort", abort);
      await file?.close().catch(() => undefined);
    }
  };
  return {
    exportDatabase: (request) => transfer("export", request),
    importDatabase: (request) => transfer("import", request)
  };
};
