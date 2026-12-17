import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProcessExecutionAttestation,
  ProcessExecutionHandle
} from "@koed-labs/mcp-server/process-execution";
import { createContainerServiceProfile } from "../benchmark/container-services.js";
import { parseContainerRuntimeManifest } from "../benchmark/runtime-manifest.js";
import { runtimeFixture } from "../benchmark/runtime-manifest.test-fixtures.js";
import {
  prepareBeamContainers,
  type BeamContainerDependencies
} from "./container.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

async function fixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "koed-beam-container-test-")
  );
  directories.push(directory);
  const runtimeManifest = parseContainerRuntimeManifest(runtimeFixture());
  const serviceProfile = createContainerServiceProfile({
    embeddingImage: {
      reference: runtimeManifest.image.reference,
      id: runtimeManifest.image.id
    },
    modelPath: "/external/model.gguf"
  });
  const databaseUrl =
    "postgres://koed_eval:private-password@127.0.0.1:43210/koed_eval_fixture";
  const proof: ProcessExecutionAttestation = {
    containerName: "koed-beam-native-test",
    containerId: "a".repeat(64),
    imageId: runtimeManifest.image.id,
    nativeExecutable: runtimeManifest.binaries.codex.path,
    exitCode: 0,
    cleanupConfirmed: true
  };
  const handle: ProcessExecutionHandle = {
    child: {} as ProcessExecutionHandle["child"],
    terminal: Promise.resolve(proof),
    close: vi.fn(async () => proof),
    inspect: vi.fn()
  };
  const serviceClose = vi.fn(async () => ({
    cleanupConfirmed: true as const,
    containers: []
  }));
  const services = {
    environment: {
      DATABASE_URL:
        "postgres://koed_eval:private-password@koed-postgres:5432/koed_eval_fixture"
    },
    hostEnvironment: { DATABASE_URL: databaseUrl },
    networkName: "koed-beam-test-network",
    mounts: [],
    attestation: {
      schemaVersion:
        "koed-benchmark-container-services-attestation-v1" as const,
      profileSha256: "a".repeat(64),
      networkName: "koed-beam-test-network",
      services: []
    },
    close: serviceClose
  };
  const grants = [
    {
      id: "d",
      harness: "codex" as const,
      kind: "codex-chatgpt-file" as const,
      path: "/benchmark-owned/auth.json"
    }
  ];
  const release = vi.fn(async () => undefined);
  const tryAcquire = vi.fn(async () => ({ grants, release }));
  const nativeSpawn = vi.fn(() => handle);
  const createBackend = vi.fn<BeamContainerDependencies["createBackend"]>(
    async (options) => ({
      isolation: {
        executable: options.executable,
        cwd: options.cwd,
        environment: options.isolationEnvironment!
      },
      spawn: nativeSpawn
    })
  );
  const inspection = {
    Id: "b".repeat(64),
    Name: "/koed-benchmark-postgres-test",
    Image: serviceProfile.postgres.image.id,
    State: { Running: true },
    Config: {
      Labels: {
        "koed.benchmark.run": "beam-test",
        "koed.benchmark.job": "beam",
        "koed.benchmark.service": "postgres"
      }
    },
    NetworkSettings: { Networks: { [services.networkName]: {} } }
  };
  const runDocker = vi.fn(async (args: string[]) =>
    args[0] === "ps" ? "b".repeat(64) + "\n" : JSON.stringify([inspection])
  );
  const transfer = vi.fn(async () => undefined);
  const dependencies: BeamContainerDependencies = {
    prepareServices: vi.fn(async () => services),
    createBackend,
    resolveGrants: vi.fn(async () => grants),
    createPool: () => ({ tryAcquire }),
    runDocker,
    transfer
  };
  const options = {
    directory,
    runtimeManifest,
    serviceProfile,
    authDescriptor: "/operational/grants.json",
    authGrant: "d",
    planId: "beam-test"
  };
  return {
    directory,
    options,
    dependencies,
    handle,
    serviceClose,
    release,
    tryAcquire,
    nativeSpawn,
    createBackend,
    inspection,
    runDocker,
    transfer,
    databaseUrl
  };
}

describe("BEAM controlled runtime", () => {
  it("uses a validated reference job scope for services, native execution, authority and database ownership", async () => {
    const f = await fixture();
    f.inspection.Config.Labels["koed.benchmark.job"] = "locomo-case-0";
    const runtime = await prepareBeamContainers(
      { ...f.options, jobId: "locomo-case-0" },
      f.dependencies
    );
    expect(f.dependencies.prepareServices).toHaveBeenCalledWith(
      f.options.serviceProfile,
      expect.objectContaining({ jobId: "locomo-case-0" })
    );
    expect(f.createBackend.mock.calls[0]?.[0]).toMatchObject({
      namePrefix: "koed-locomo-case-0-native",
      labels: { "koed.benchmark.job": "locomo-case-0" }
    });
    const release = await runtime.backend.acquire!();
    expect(f.tryAcquire).toHaveBeenCalledWith(
      { codex: 1 },
      { planId: "beam-test", jobId: "locomo-case-0" }
    );
    await release();
    await runtime.dumpDatabase(f.databaseUrl, "/unused");
    await runtime.restoreDatabase(f.databaseUrl, "/unused");
    expect(f.runDocker.mock.calls[0]?.[0]).toContain(
      "label=koed.benchmark.job=locomo-case-0"
    );
    f.inspection.Config.Labels["koed.benchmark.job"] = "beam";
    await expect(
      runtime.dumpDatabase(f.databaseUrl, "/unused")
    ).rejects.toThrow("ownership");
    await runtime.close();
  });

  it("rejects unsafe job IDs before acquiring authority or creating services", async () => {
    const f = await fixture();
    for (const jobId of [
      "",
      "../beam",
      "beam\nother",
      "opensprite;",
      "UPPER"
    ]) {
      await expect(
        prepareBeamContainers({ ...f.options, jobId }, f.dependencies)
      ).rejects.toThrow("job ID");
    }
    expect(f.dependencies.resolveGrants).not.toHaveBeenCalled();
    expect(f.dependencies.prepareServices).not.toHaveBeenCalled();
  });
  it("pins native execution and admits only the role-local minimal environment", async () => {
    const f = await fixture();
    const runtime = await prepareBeamContainers(f.options, f.dependencies);
    const options = f.createBackend.mock.calls[0]![0];
    expect(options).toMatchObject({
      image: f.options.runtimeManifest.image,
      executable: "/usr/local/bin/codex",
      nativeBinarySha256: f.options.runtimeManifest.binaries.codex.sha256,
      codexAuthorityFile: "/benchmark-owned/auth.json",
      cwd: "/role/work",
      cpus: 2,
      memoryBytes: 4 * 1024 ** 3,
      pidsLimit: 256,
      binaryLabel: "koed.benchmark.binary-sha256.codex",
      mounts: [],
      labels: {
        "koed.benchmark.run": "beam-test",
        "koed.benchmark.job": "beam"
      }
    });
    expect(options.environmentAllowlist).toEqual([
      "PATH",
      "HOME",
      "CODEX_HOME",
      "TMPDIR",
      "LANG"
    ]);
    expect(runtime.backend.isolation?.environment.HOME).toBe("/role/home");
    expect(options.roleStateRoot).toContain(f.directory + "/native-roles-");
    expect(f.tryAcquire).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("leases the dedicated authority for each process and records verified cleanup", async () => {
    const f = await fixture();
    const runtime = await prepareBeamContainers(f.options, f.dependencies);
    const release = await runtime.backend.acquire!();
    runtime.backend.spawn({
      executable: runtime.backend.isolation!.executable,
      args: [],
      cwd: runtime.backend.isolation!.cwd,
      env: {}
    });
    expect(f.tryAcquire).toHaveBeenCalledWith(
      { codex: 1 },
      { planId: "beam-test", jobId: "beam" }
    );
    expect(f.release).not.toHaveBeenCalled();
    await release();
    expect(f.release).toHaveBeenCalledTimes(1);
    await runtime.close();
    await runtime.close();
    expect(f.serviceClose).toHaveBeenCalledTimes(1);
    const proof = JSON.parse(
      await readFile(
        path.join(f.directory, "container-attestation.json"),
        "utf8"
      )
    ) as { cleanupConfirmed: boolean; native: unknown[] };
    expect(proof.cleanupConfirmed).toBe(true);
    expect(proof.native).toHaveLength(1);
    expect(JSON.stringify(proof)).not.toContain("private-password");
  });

  it("retains authority custody and service dependencies when native cleanup is uncertain", async () => {
    const f = await fixture();
    f.nativeSpawn.mockImplementation(() => {
      throw new Error("uncertain native admission");
    });
    const runtime = await prepareBeamContainers(f.options, f.dependencies);
    const release = await runtime.backend.acquire!();
    expect(() =>
      runtime.backend.spawn({
        executable: "codex",
        args: [],
        cwd: "/role/work",
        env: {}
      })
    ).toThrow();
    await expect(release()).rejects.toThrow("reconciliation");
    await expect(runtime.close()).rejects.toThrow("reconciliation");
    expect(f.release).not.toHaveBeenCalled();
    expect(f.serviceClose).not.toHaveBeenCalled();
    const proof = JSON.parse(
      await readFile(
        path.join(f.directory, "container-attestation.json"),
        "utf8"
      )
    ) as { cleanupConfirmed: boolean };
    expect(proof.cleanupConfirmed).toBe(false);
  });

  it("checks owned PostgreSQL identity and passes the password only via the environment channel", async () => {
    const f = await fixture();
    const runtime = await prepareBeamContainers(f.options, f.dependencies);
    const branchUrl = f.databaseUrl.replace("koed_eval_fixture", "beam_branch");
    await runtime.dumpDatabase(
      branchUrl,
      path.join(f.directory, "retained.dump")
    );
    await runtime.restoreDatabase(
      branchUrl,
      path.join(f.directory, "retained.dump")
    );
    expect(f.runDocker.mock.calls[0]![0]).toContain(
      "label=koed.benchmark.run=beam-test"
    );
    expect(f.transfer.mock.calls).toHaveLength(2);
    const dump = f.transfer.mock.calls[0] as unknown as [
      string[],
      string,
      string,
      string
    ];
    expect(dump[0]).toContain("--format=custom");
    expect(dump[0]).toContain("PGPASSWORD");
    expect(dump[0]).toContain("beam_branch");
    expect(dump[0]).not.toContain("private-password");
    expect(dump[1]).toBe("private-password");
    expect(dump[3]).toBe("dump");
    const restore = f.transfer.mock.calls[1] as unknown as [
      string[],
      string,
      string,
      string
    ];
    expect(restore[0]).toContain("--exit-on-error");
    expect(restore[3]).toBe("restore");
    await runtime.close();
  });

  it("rejects foreign database authority and unrelated inspected containers", async () => {
    const f = await fixture();
    const runtime = await prepareBeamContainers(f.options, f.dependencies);
    await expect(
      runtime.dumpDatabase(f.databaseUrl.replace("43210", "43211"), "/unused")
    ).rejects.toThrow("authority");
    expect(f.runDocker).not.toHaveBeenCalled();
    f.inspection.Config.Labels["koed.benchmark.job"] = "harbor-controller";
    await expect(
      runtime.dumpDatabase(f.databaseUrl, "/unused")
    ).rejects.toThrow("ownership");
    expect(f.transfer).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("rejects ambiguous owned PostgreSQL matches and busy dedicated grants", async () => {
    const f = await fixture();
    const runtime = await prepareBeamContainers(f.options, f.dependencies);
    f.runDocker.mockResolvedValue("b".repeat(64) + "\n" + "c".repeat(64));
    await expect(
      runtime.dumpDatabase(f.databaseUrl, "/unused")
    ).rejects.toThrow("ambiguous");
    f.dependencies.createPool = () => ({ tryAcquire: async () => undefined });
    const busy = await prepareBeamContainers(
      { ...f.options, directory: path.join(f.directory, "busy") },
      f.dependencies
    );
    await expect(busy.backend.acquire!()).rejects.toThrow("busy");
    await busy.close();
    await runtime.close();
  });
});
