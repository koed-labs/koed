import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ProcessExecutionHandle } from "@koed-labs/mcp-server/process-execution";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContainerDatabaseArchive } from "./container-postgres-archive.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((dir) => rm(dir, { recursive: true }))
  );
});

const fixture = async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "koed-archive-test-"));
  directories.push(directory);
  const archivePath = path.join(directory, "archive.dump");
  await writeFile(archivePath, "fixture", { mode: 0o600 });
  const controller = new AbortController();
  const owner = {
    inspect: vi.fn(async () => ({
      id: "a".repeat(64),
      running: true,
      ports: {}
    }))
  } as unknown as ProcessExecutionHandle;
  const closeOwner = vi.fn(async () => undefined);
  let closed = false;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true)
  });
  const spawn = vi.fn(
    (_binary: string, _args: string[]) =>
      child as unknown as ChildProcessWithoutNullStreams
  );
  const archive = createContainerDatabaseArchive({
    dockerBinary: "/usr/bin/docker",
    owner,
    closeOwner,
    signal: controller.signal,
    isClosed: () => closed,
    spawn
  });
  return {
    archive,
    archivePath,
    directory,
    controller,
    owner,
    closeOwner,
    child,
    spawn,
    close: () => {
      closed = true;
      controller.abort();
    }
  };
};

describe("owned PostgreSQL archive transport", () => {
  it("rejects a pre-aborted operation without inspecting or touching the file", async () => {
    const f = await fixture();
    await expect(
      f.archive.exportDatabase({
        databaseName: "koed_fixture",
        path: f.archivePath,
        signal: AbortSignal.abort()
      })
    ).rejects.toThrow("DATABASE_ARCHIVE_FAILED");
    expect(f.owner.inspect).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(await readFile(f.archivePath, "utf8")).toBe("fixture");
  });

  it.each(["exportDatabase", "importDatabase"] as const)(
    "cancels %s with its operation signal and closes the owner",
    async (operation) => {
      const f = await fixture();
      const controller = new AbortController();
      f.child.kill.mockImplementation(() => {
        queueMicrotask(() => f.child.emit("close", null));
        return true;
      });
      f.spawn.mockImplementation(() => {
        setImmediate(() => controller.abort());
        return f.child as unknown as ChildProcessWithoutNullStreams;
      });
      await expect(
        f.archive[operation]({
          databaseName: "koed_fixture",
          path: f.archivePath,
          signal: controller.signal
        })
      ).rejects.toThrow("DATABASE_ARCHIVE_FAILED");
      expect(f.child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(f.closeOwner).toHaveBeenCalledTimes(1);
      expect(await readFile(f.archivePath, "utf8")).toBe(
        operation === "exportDatabase" ? "" : "fixture"
      );
    }
  );

  it("streams custom PG17 exports into the existing private file without credentials", async () => {
    const f = await fixture();
    f.spawn.mockImplementation(() => {
      setImmediate(() => {
        f.child.stdout.end("PGDMPfixture");
        f.child.emit("close", 0);
      });
      return f.child as unknown as ChildProcessWithoutNullStreams;
    });
    await f.archive.exportDatabase({
      databaseName: "koed_fixture",
      path: f.archivePath
    });
    expect(await readFile(f.archivePath, "utf8")).toBe("PGDMPfixture");
    expect(f.owner.inspect).toHaveBeenCalledTimes(1);
    expect(f.spawn.mock.calls[0]).toEqual([
      "/usr/bin/docker",
      [
        "exec",
        "--interactive",
        "a".repeat(64),
        "/usr/lib/postgresql/17/bin/pg_dump",
        "--host=/var/run/postgresql",
        "--username=koed_eval",
        "--no-password",
        "--no-owner",
        "--no-acl",
        "--dbname=koed_fixture",
        "--format=custom"
      ]
    ]);
    expect(f.closeOwner).not.toHaveBeenCalled();
  });

  it("streams imports through pg_restore with exit-on-error", async () => {
    const f = await fixture();
    const chunks: Buffer[] = [];
    f.child.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    f.child.stdin.on("finish", () => f.child.emit("close", 0));
    await f.archive.importDatabase({
      databaseName: "koed_fixture",
      path: f.archivePath
    });
    expect(Buffer.concat(chunks).toString()).toBe("fixture");
    expect(f.spawn.mock.calls[0]?.[1]).toContain("--exit-on-error");
    expect(f.spawn.mock.calls[0]?.[1]).toContain(
      "/usr/lib/postgresql/17/bin/pg_restore"
    );
  });

  it("rejects unsafe database names and symlink paths before inspecting or executing", async () => {
    const f = await fixture();
    const link = path.join(f.directory, "link");
    await symlink(f.archivePath, link);
    for (const request of [
      { databaseName: "--dbname=other", path: f.archivePath },
      { databaseName: "koed_fixture", path: link },
      {
        databaseName: "koed_fixture",
        path: path.join(f.directory, "..", "missing")
      }
    ]) {
      await expect(f.archive.exportDatabase(request)).rejects.toThrow(
        "DATABASE_ARCHIVE_FAILED"
      );
    }
    expect(f.owner.inspect).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(await readFile(f.archivePath, "utf8")).toBe("fixture");
  });

  it("fails closed on failed ownership inspection without touching archive contents", async () => {
    const f = await fixture();
    vi.mocked(f.owner.inspect).mockRejectedValue(
      new Error("secret diagnostics")
    );
    await expect(
      f.archive.exportDatabase({
        databaseName: "koed_fixture",
        path: f.archivePath
      })
    ).rejects.toThrow("CONTAINER_SERVICES_DATABASE_ARCHIVE_FAILED");
    expect(f.spawn).not.toHaveBeenCalled();
    expect(await readFile(f.archivePath, "utf8")).toBe("fixture");
  });

  it("aborts active transfers, closes the owner and clears a partial export", async () => {
    const f = await fixture();
    f.spawn.mockImplementation(() => {
      setImmediate(() => {
        f.child.stdout.write("partial");
        f.close();
      });
      return f.child as unknown as ChildProcessWithoutNullStreams;
    });
    await expect(
      f.archive.exportDatabase({
        databaseName: "koed_fixture",
        path: f.archivePath
      })
    ).rejects.toThrow("DATABASE_ARCHIVE_FAILED");
    expect(f.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(f.closeOwner).toHaveBeenCalledTimes(1);
    expect(await readFile(f.archivePath, "utf8")).toBe("");
    await expect(
      f.archive.importDatabase({
        databaseName: "koed_fixture",
        path: f.archivePath
      })
    ).rejects.toThrow("DATABASE_ARCHIVE_FAILED");
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it("sanitizes tool failures and closes the owner", async () => {
    const f = await fixture();
    f.spawn.mockImplementation(() => {
      setImmediate(() => {
        f.child.stderr.end("password=secret");
        f.child.stdout.end("partial");
        f.child.emit("close", 1);
      });
      return f.child as unknown as ChildProcessWithoutNullStreams;
    });
    await expect(
      f.archive.exportDatabase({
        databaseName: "koed_fixture",
        path: f.archivePath
      })
    ).rejects.toThrow(/^CONTAINER_SERVICES_DATABASE_ARCHIVE_FAILED$/u);
    expect(f.closeOwner).toHaveBeenCalledTimes(1);
    expect(await readFile(f.archivePath, "utf8")).toBe("");
  });
});
