import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import {
  createDockerProcessExecutionBackend,
  createOwnedDockerNetwork,
  type ProcessExecutionAttestation,
  type ProcessExecutionHandle
} from "@koed-labs/mcp-server/process-execution";
import { createContainerDatabaseArchive } from "./container-postgres-archive.js";
import {
  containerServiceProbes,
  containerServiceRegistryPins
} from "./container-services.js";

const enabled = process.env.KOED_RUN_POSTGRES_ARCHIVE_SMOKE === "1";
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

it.skipIf(!enabled)(
  "round-trips a custom archive through independent owned PostgreSQL 17 services",
  async () => {
    const dockerBinary = "/usr/bin/docker";
    const run = `koed-pg-archive-smoke-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const labels = {
      "koed.benchmark.run": run,
      "koed.benchmark.job": "postgres-archive-smoke",
      "koed.benchmark.component": "product-services",
      "koed.benchmark.service": "postgres",
      "koed.benchmark.task": "controlled-postgres-archives"
    };
    const output =
      process.env.KOED_POSTGRES_ARCHIVE_SMOKE_DIRECTORY ??
      path.join(os.tmpdir(), "koed-postgres-archive-smoke-receipts");
    await mkdir(output, { recursive: true, mode: 0o700 });
    const archivePath = path.join(output, `${run}.dump`);
    const receiptPath = path.join(output, `${run}.json`);
    await writeFile(archivePath, "", { mode: 0o600, flag: "wx" });
    const roots: string[] = [];
    const closers: (() => Promise<void>)[] = [];
    const cleanup: ProcessExecutionAttestation[] = [];
    const receipt: Record<string, unknown> = {
      schemaVersion: "koed-postgres-archive-smoke-v1",
      run,
      success: false,
      cleanupConfirmed: false,
      postgresImageId: containerServiceRegistryPins.postgres.id
    };
    const query = async <T>(
      url: string,
      operation: (client: Client) => Promise<T>
    ): Promise<T> => {
      const client = new Client({
        connectionString: url,
        connectionTimeoutMillis: 2000,
        query_timeout: 10_000
      });
      client.on("error", () => undefined);
      try {
        await client.connect();
        return await operation(client);
      } finally {
        await client.end().catch(() => undefined);
      }
    };
    let phase = "network";
    try {
      const network = await createOwnedDockerNetwork({
        dockerBinary,
        namePrefix: run,
        labels
      });
      closers.push(() => network.close());
      const start = async () => {
        const directory = await mkdtemp(
          path.join(os.tmpdir(), "koed-pg-archive-smoke-")
        );
        roots.push(directory);
        await chmod(directory, 0o700);
        const data = path.join(directory, "data");
        const passwordFile = path.join(directory, "password");
        await mkdir(data, { mode: 0o700 });
        const password = randomBytes(32).toString("hex");
        await writeFile(passwordFile, password, { mode: 0o600, flag: "wx" });
        const executable = "/usr/local/bin/docker-entrypoint.sh";
        const backend = await createDockerProcessExecutionBackend({
          dockerBinary,
          image: containerServiceRegistryPins.postgres,
          namePrefix: run,
          labels,
          executable,
          cwd: "/tmp",
          user: `${process.getuid!()}:${process.getgid!()}`,
          cpus: 1,
          memoryBytes: 1024 ** 3,
          pidsLimit: 128,
          network: network.name,
          publishPorts: [5432],
          postgresSocketTmpfs: true,
          mounts: [
            {
              source: data,
              target: "/var/lib/postgresql/data",
              readOnly: false
            },
            {
              source: passwordFile,
              target: "/services/secrets/postgres-password",
              readOnly: true
            }
          ],
          environmentAllowlist: [
            "PATH",
            "PGDATA",
            "POSTGRES_USER",
            "POSTGRES_DB",
            "POSTGRES_PASSWORD_FILE"
          ]
        });
        const owner: ProcessExecutionHandle = backend.spawn({
          executable,
          args: [
            "postgres",
            "-c",
            "max_connections=40",
            "-c",
            "shared_buffers=128MB"
          ],
          cwd: "/tmp",
          env: {
            PATH: "/usr/lib/postgresql/17/bin:/usr/local/bin:/usr/bin:/bin",
            PGDATA: "/var/lib/postgresql/data/data",
            POSTGRES_USER: "koed_eval",
            POSTGRES_DB: "koed_eval_fixture",
            POSTGRES_PASSWORD_FILE: "/services/secrets/postgres-password"
          }
        });
        owner.child.stdout.resume();
        owner.child.stderr.resume();
        const lifetime = new AbortController();
        let closing: Promise<void> | undefined;
        const close = () =>
          (closing ??= (async () => {
            lifetime.abort();
            cleanup.push(await owner.close());
          })());
        closers.push(close);
        const deadline = Date.now() + 60_000;
        let url: string | undefined;
        while (Date.now() < deadline) {
          const state = await owner.inspect();
          const port = state.ports["5432/tcp"]?.[0];
          if (state.running && port?.hostIp === "127.0.0.1") {
            const candidate = `postgresql://koed_eval:${password}@127.0.0.1:${port.hostPort}/koed_eval_fixture`;
            try {
              await containerServiceProbes.postgres({
                url: candidate,
                pgvectorVersion:
                  containerServiceRegistryPins.postgres.pgvectorVersion
              });
              url = candidate;
              break;
            } catch {
              /* PostgreSQL is still initializing. */
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!url) throw new Error("POSTGRES_ARCHIVE_SMOKE_READINESS_FAILED");
        return {
          url,
          close,
          id: (await owner.inspect()).id,
          archive: createContainerDatabaseArchive({
            dockerBinary,
            owner,
            closeOwner: close,
            signal: lifetime.signal,
            isClosed: () => closing !== undefined
          })
        };
      };
      const databaseName = "koed_eval_archive_smoke";
      const expected = [
        { id: 1, body: "Synthetic archive fixture alpha" },
        { id: 2, body: "Synthetic archive fixture beta" }
      ];
      phase = "source-start";
      const source = await start();
      await query(source.url, (client) =>
        client.query(`CREATE DATABASE ${databaseName}`)
      );
      const sourceUrl = new URL(source.url);
      sourceUrl.pathname = `/${databaseName}`;
      await query(sourceUrl.toString(), async (client) => {
        await client.query(
          "CREATE TABLE archive_fixture (id integer PRIMARY KEY, body text NOT NULL)"
        );
        for (const row of expected)
          await client.query("INSERT INTO archive_fixture VALUES ($1, $2)", [
            row.id,
            row.body
          ]);
      });
      phase = "export";
      const exportStarted = performance.now();
      await source.archive.exportDatabase({ databaseName, path: archivePath });
      receipt.exportMilliseconds = Math.round(
        performance.now() - exportStarted
      );
      receipt.archiveBytes = (await stat(archivePath)).size;
      receipt.archiveSha256 = hash(await readFile(archivePath));
      phase = "source-close";
      await source.close();
      phase = "target-start";
      const target = await start();
      expect(target.id).not.toBe(source.id);
      await query(target.url, (client) =>
        client.query(`CREATE DATABASE ${databaseName}`)
      );
      phase = "import";
      const importStarted = performance.now();
      await target.archive.importDatabase({ databaseName, path: archivePath });
      receipt.importMilliseconds = Math.round(
        performance.now() - importStarted
      );
      const targetUrl = new URL(target.url);
      targetUrl.pathname = `/${databaseName}`;
      phase = "content-validation";
      const restored = await query(targetUrl.toString(), (client) =>
        client.query("SELECT id, body FROM archive_fixture ORDER BY id")
      );
      expect(restored.rows).toEqual(expected);
      receipt.expectedContentSha256 = hash(JSON.stringify(expected));
      receipt.restoredContentSha256 = hash(JSON.stringify(restored.rows));
      receipt.independentContainerIds = [source.id, target.id];
      receipt.success = true;
    } catch {
      receipt.failedPhase = phase;
      throw new Error(
        `POSTGRES_ARCHIVE_SMOKE_FAILED_${phase.toUpperCase().replaceAll("-", "_")}`
      );
    } finally {
      let closed = true;
      for (const close of [...closers].reverse()) {
        try {
          await close();
        } catch {
          closed = false;
        }
      }
      if (closed)
        await Promise.all(
          roots.map((root) => rm(root, { recursive: true, force: true }))
        );
      else receipt.preservedDirectories = roots;
      const remainingContainers = execFileSync(
        dockerBinary,
        [
          "ps",
          "--all",
          "--quiet",
          "--filter",
          `label=koed.benchmark.run=${run}`
        ],
        { encoding: "utf8" }
      ).trim();
      const remainingNetworks = execFileSync(
        dockerBinary,
        [
          "network",
          "ls",
          "--quiet",
          "--filter",
          `label=koed.benchmark.run=${run}`
        ],
        { encoding: "utf8" }
      ).trim();
      receipt.cleanup = cleanup;
      receipt.cleanupConfirmed =
        closed && !remainingContainers && !remainingNetworks;
      await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx"
      });
      expect(receipt.cleanupConfirmed).toBe(true);
    }
  },
  180_000
);
