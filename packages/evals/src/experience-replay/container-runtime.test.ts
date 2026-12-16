import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeFixture } from "../benchmark/runtime-manifest.test-fixtures.js";
import {
  ContainerServicesAdmissionError,
  createContainerServiceProfile
} from "../benchmark/container-services.js";
import type { ResolvedExperienceReplayConfig } from "./core/index.js";
import { resolveExperienceReplayConfig } from "./core/index.js";
import { createCliExperienceReplayDependencies } from "./runtime-options.js";
import { OracleCampaignTemplateCache } from "./oracle-campaign-template-cache.js";
import type { createExperienceReplayCoordinatorDependencies } from "./coordinator-dependencies.js";
import {
  resolveMemoryAnswerWorkerConfig,
  resolveLcmSummaryWorkerConfig,
  loadPrompt,
  LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
} from "@koed-labs/mcp-server";
import type { startLocalAiRuntime } from "@koed-labs/mcp-server/runtime-contracts";
import {
  ControlledProcessLaunchError,
  type ProcessExecutionHandle,
  type DockerProcessExecutionOptions
} from "@koed-labs/mcp-server/process-execution";

const mocks = vi.hoisted(() => ({
  release: vi.fn(async () => undefined),
  serviceClose: vi.fn(async () => ({ cleanupConfirmed: true, containers: [] })),
  prepareServices: vi.fn(),
  createBackend: vi.fn(),
  createTokenizer: vi.fn(),
  tokenizerClose: vi.fn(),
  resolveGrants: vi.fn(),
  construct: vi.fn<typeof createExperienceReplayCoordinatorDependencies>()
}));
vi.mock("./coordinator-dependencies.js", async (original) => {
  const actual =
    await original<typeof import("./coordinator-dependencies.js")>();
  mocks.construct.mockImplementation(
    actual.createExperienceReplayCoordinatorDependencies
  );
  return {
    ...actual,
    createExperienceReplayCoordinatorDependencies: mocks.construct
  };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: (command: string) => {
      if (command !== "git")
        throw new Error("Unexpected external process in runtime construction");
      return { status: 0 };
    },
    execFileSync: (command: string) => {
      if (command !== "git")
        throw new Error("Unexpected external process in runtime construction");
      return "c".repeat(40);
    }
  };
});
vi.mock("../benchmark/provenance.js", async (original) => ({
  ...(await original<typeof import("../benchmark/provenance.js")>()),
  repositoryProvenance: async () => ({
    repository_commit: "c".repeat(40),
    source_fingerprint: "d".repeat(64),
    execution_fingerprint: "e".repeat(64)
  })
}));
vi.mock("../benchmark/auth-descriptor.js", async (original) => ({
  ...(await original<typeof import("../benchmark/auth-descriptor.js")>()),
  resolveBenchmarkAuthGrants: mocks.resolveGrants,
  BenchmarkAuthPool: class {
    async tryAcquire() {
      return { grants: [], release: mocks.release };
    }
  }
}));
vi.mock("../benchmark/container-services.js", async (original) => ({
  ...(await original<typeof import("../benchmark/container-services.js")>()),
  prepareContainerServices: mocks.prepareServices
}));
vi.mock("@koed-labs/mcp-server/process-execution", async (original) => ({
  ...(await original<
    typeof import("@koed-labs/mcp-server/process-execution")
  >()),
  createDockerProcessExecutionBackend: mocks.createBackend,
  createPersistentContainerExecution: mocks.createTokenizer
}));
import {
  extractExperienceReplayContainerArguments,
  assertContainerResumeBinding,
  writeContainerRunBinding,
  prepareExperienceReplayContainerRuntime
} from "./container-runtime.js";

const roots: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveGrants.mockResolvedValue([
    {
      id: "coding",
      harness: "codex",
      path: "/synthetic-independent-authority/auth.json",
      kind: "codex-chatgpt-file"
    }
  ]);
  mocks.prepareServices.mockResolvedValue({
    networkName: "owned-fixture-network",
    hostEnvironment: {},
    environment: {},
    mounts: [],
    attestation: {},
    close: mocks.serviceClose
  });
  mocks.createBackend.mockImplementation(
    async (options: DockerProcessExecutionOptions) => ({
      isolation: {
        executable: options.executable,
        cwd: options.cwd,
        environment: options.isolationEnvironment
      },
      spawn: vi.fn(() => {
        throw new Error("No model invocation is expected in preparation");
      })
    })
  );
  mocks.createTokenizer.mockResolvedValue({
    spawn: vi.fn(),
    close: mocks.tokenizerClose
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    for (const entry of await readdir(root)) {
      if (!entry.startsWith("container-controller-")) continue;
      try {
        const pointer = JSON.parse(
          await readFile(
            path.join(root, entry, "harbor-private-workspace.json"),
            "utf8"
          )
        ) as { privateParent: string };
        if (
          path.dirname(pointer.privateParent) !== os.tmpdir() ||
          !path
            .basename(pointer.privateParent)
            .startsWith("koed-tb4-harbor-private-")
        )
          throw new Error("Unexpected test-owned workspace");
        await rm(pointer.privateParent, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});

const fixture = async (harness: "codex" | "claude" = "codex") => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "koed-tb4-container-test-")
  );
  roots.push(root);
  const runtime = runtimeFixture();
  const profile = {
    schema_version: "koed-experience-replay-container-profile-v1",
    runtime,
    auth_grants: { coding: { harness, id: "coding" } }
  };
  const profilePath = path.join(root, "profile.json");
  await writeFile(profilePath, JSON.stringify(profile));
  const config = {
    concurrency: 1,
    coding_agent: { harness },
    codex_cli: {
      container_sha256: runtime.binaries.codex.sha256,
      container_code_mode_host_sha256: runtime.binaries.code_mode_host.sha256
    },
    embedding: { tokenizer_binary_sha256: runtime.binaries.tokenizer.sha256 },
    output_dir: root
  } as unknown as ResolvedExperienceReplayConfig;
  if (harness === "claude") {
    const grant = path.join(root, "synthetic-claude-token");
    await writeFile(grant, "sk-ant-oat-synthetic-offline-fixture", {
      mode: 0o600
    });
    mocks.resolveGrants.mockResolvedValue([
      { id: "coding", harness, path: grant, kind: "claude-oauth-token-file" }
    ]);
  }
  return {
    root,
    profilePath,
    profile,
    config,
    environment: {
      KOED_EXPERIENCE_REPLAY_DOCKER_BINARY: "/usr/bin/docker",
      KOED_EXPERIENCE_REPLAY_TOKENIZER_MODEL_PATH:
        "/synthetic-model/embedding.gguf"
    },
    authDescriptorPath: path.join(root, "operational-auth.json")
  };
};

describe("TB4 controlled runtime binding", () => {
  it.each([
    { declared: undefined, operational: 2 },
    { declared: 2, operational: undefined },
    { declared: 2, operational: 4 }
  ])(
    "rejects coding reader policy drift before service admission ($declared/$operational)",
    async ({ declared, operational }) => {
      const input = await fixture("claude");
      await writeFile(
        input.profilePath,
        JSON.stringify({
          ...input.profile,
          auth_grants: {
            coding: {
              ...input.profile.auth_grants.coding,
              max_concurrent_readers: declared
            }
          }
        })
      );
      mocks.resolveGrants.mockResolvedValue([
        {
          id: "coding",
          harness: "claude",
          path: path.join(input.root, "synthetic-claude-token"),
          kind: "claude-oauth-token-file",
          maxConcurrentReaders: operational
        }
      ]);
      await expect(
        prepareExperienceReplayContainerRuntime({
          ...input,
          kind: "cold_baseline"
        })
      ).rejects.toThrow("reader policy differs");
      expect(mocks.prepareServices).not.toHaveBeenCalled();
      expect(mocks.createBackend).not.toHaveBeenCalled();
    }
  );
  it("admits an exactly bound shared Claude coding policy without changing native concurrency", async () => {
    const input = await fixture("claude");
    await writeFile(
      input.profilePath,
      JSON.stringify({
        ...input.profile,
        auth_grants: {
          coding: {
            ...input.profile.auth_grants.coding,
            max_concurrent_readers: 4
          }
        }
      })
    );
    mocks.resolveGrants.mockResolvedValue([
      {
        id: "coding",
        harness: "claude",
        path: path.join(input.root, "synthetic-claude-token"),
        kind: "claude-oauth-token-file",
        maxConcurrentReaders: 4
      }
    ]);
    const runtime = await prepareExperienceReplayContainerRuntime({
      ...input,
      kind: "cold_baseline"
    });
    expect(input.config.concurrency).toBe(1);
    await runtime.close();
  });
  it.each([
    { harness: "codex" as const, attempts: "1", expected: 1 },
    { harness: "claude" as const, attempts: "1", expected: 1 },
    { harness: "codex" as const, attempts: undefined, expected: 2 }
  ])(
    "constructs $harness product workers with selected retry control $attempts and the pinned image executable",
    async ({ harness, attempts, expected }) => {
      const input = await fixture(harness);
      const codingPath = path.join(input.root, "coding-auth.json");
      const helperPath = path.join(input.root, "helper-auth.json");
      await writeFile(
        codingPath,
        JSON.stringify({ auth_mode: "chatgpt", tokens: {} }),
        { mode: 0o600 }
      );
      await writeFile(
        helperPath,
        JSON.stringify({ auth_mode: "chatgpt", tokens: {} }),
        { mode: 0o600 }
      );
      const coding =
        harness === "codex"
          ? {
              id: "coding",
              harness,
              path: codingPath,
              kind: "codex-chatgpt-file"
            }
          : {
              id: "coding",
              harness,
              path: path.join(input.root, "synthetic-claude-token"),
              kind: "claude-oauth-token-file"
            };
      mocks.resolveGrants.mockResolvedValue([
        coding,
        {
          id: "helper",
          harness: "codex",
          path: helperPath,
          kind: "codex-chatgpt-file"
        }
      ]);
      const services = createContainerServiceProfile({
        embeddingImage: {
          reference: `sha256:${"a".repeat(64)}`,
          id: `sha256:${"a".repeat(64)}`
        },
        modelPath: "/fixture/model.gguf"
      });
      await writeFile(
        input.profilePath,
        JSON.stringify({
          ...input.profile,
          service_profile: services,
          auth_grants: {
            ...input.profile.auth_grants,
            helpers: { harness: "codex", id: "helper" }
          }
        })
      );
      mocks.prepareServices.mockResolvedValue({
        networkName: "owned-fixture-network",
        hostEnvironment: {
          DATABASE_URL:
            "postgresql://fixture-user:fixture-password@127.0.0.1:5432/template",
          EMBEDDING_SERVICE_URL: "http://127.0.0.1:8080",
          EMBEDDING_SERVICE_TOKEN: "fixture-embedding-token"
        },
        environment: {},
        mounts: [],
        attestation: {},
        databaseArchive: {
          exportDatabase: vi.fn(),
          importDatabase: vi.fn()
        },
        close: mocks.serviceClose
      });
      const smoke = JSON.parse(
        await readFile(
          new URL("./fixtures/smoke.config.json", import.meta.url),
          "utf8"
        )
      ) as Record<string, unknown>;
      const base = resolveExperienceReplayConfig(smoke);
      const config: ResolvedExperienceReplayConfig = {
        ...base,
        ...input.config,
        profile: "full",
        coding_agent: { ...base.coding_agent, harness },
        embedding: { ...base.embedding, ...input.config.embedding },
        lcm_summary: {
          ...base.lcm_summary,
          prompt_version: loadPrompt("lcm-summary-leaf").version,
          output_schema_version: LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION
        }
      };
      const runtimeInput = {
        ...input,
        config,
        kind: "oracle_seeded_campaign" as const,
        environment: {
          ...input.environment,
          KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST: "172.20.1.2",
          MEMORY_CODEX_APP_SERVER_BINARY:
            "/host/executable-must-not-be-selected",
          KOED_EXPERIENCE_REPLAY_CONTAINER_CODEX_BINARY:
            input.profile.runtime.binaries.codex.path,
          KOED_EXPERIENCE_REPLAY_CONTAINER_CLAUDE_BINARY:
            input.profile.runtime.binaries.claude.path,
          KOED_EXPERIENCE_REPLAY_TOKENIZER_BINARY:
            input.profile.runtime.binaries.tokenizer.path,
          MEMORY_ANSWER_MAX_SEARCHES: "99",
          KOED_EXPERIENCE_REPLAY_CAMPAIGN_TEMPLATE_CACHE_DIR: path.join(
            input.root,
            "shared-template-cache"
          ),
          ...(attempts === undefined
            ? {}
            : {
                MEMORY_ANSWER_MAX_ATTEMPTS: attempts,
                MEMORY_LCM_SUMMARY_MAX_ATTEMPTS: attempts
              })
        }
      };
      const runtime =
        await prepareExperienceReplayContainerRuntime(runtimeInput);
      try {
        const start = vi.fn<typeof startLocalAiRuntime>(async () => {
          throw new Error("Captured title configuration without generation");
        });
        const dependencies = createCliExperienceReplayDependencies(
          config,
          runtime.environment,
          "fixture-product",
          {},
          "subscription",
          false,
          "oracle_seeded_campaign",
          {
            ...runtime.processExecution,
            productRuntimeDependencies: {
              ...runtime.processExecution.productRuntimeDependencies,
              startRuntime: start
            }
          }
        );
        expect(typeof dependencies.prepareCampaignTemplate).toBe("function");
        const constructed = mocks.construct.mock.calls.at(-1)![0];
        expect(constructed.dockerBridgeHost).toBe("172.20.1.2");
        const cacheDirectory = constructed.campaignTemplateCacheDirectory!;
        expect(cacheDirectory).toBe(
          runtime.environment.KOED_EXPERIENCE_REPLAY_CAMPAIGN_TEMPLATE_CACHE_DIR
        );
        expect(cacheDirectory).toBe(
          path.join(input.root, "shared-template-cache")
        );
        expect(constructed.databaseArchive).toBe(
          runtime.processExecution.databaseArchive
        );
        const cache = await OracleCampaignTemplateCache.open({
          cacheDirectory,
          repositoryRoot: process.cwd()
        });
        const identity = { schema: "fixture-fixed-source" };
        await cache.publish({
          identity,
          databaseName: "koed_eval_campaign_fixture",
          template: { fixture: true }
        });
        expect(await cache.lookup(identity)).not.toBeNull();
        const nextRuntime =
          await prepareExperienceReplayContainerRuntime(runtimeInput);
        try {
          const nextDirectory =
            nextRuntime.environment
              .KOED_EXPERIENCE_REPLAY_CAMPAIGN_TEMPLATE_CACHE_DIR!;
          expect(nextDirectory).toBe(cacheDirectory);
          const nextCache = await OracleCampaignTemplateCache.open({
            cacheDirectory: nextDirectory,
            repositoryRoot: process.cwd()
          });
          expect(await nextCache.lookup(identity)).not.toBeNull();
          expect(await cache.lookup(identity)).not.toBeNull();
        } finally {
          await nextRuntime.close();
        }
        const effective = constructed.productRuntimeEnvironment!;
        const answer = resolveMemoryAnswerWorkerConfig({ ...effective });
        const lcm = resolveLcmSummaryWorkerConfig({ ...effective });
        expect(answer).toMatchObject({
          executablePath: input.profile.runtime.binaries.codex.path,
          maxAttempts: expected,
          maxSearches: 12
        });
        expect(lcm).toMatchObject({
          executablePath: input.profile.runtime.binaries.codex.path,
          maxAttempts: expected
        });
        const helperBackend = mocks.createBackend.mock.calls
          .map(([options]) => options as DockerProcessExecutionOptions)
          .find((options) => options.codexAuthorityFile === helperPath);
        expect(answer.executablePath).toBe(helperBackend!.executable);
        await expect(
          constructed.productRuntimeDependencies!.startRuntime!({
            environment: { ...effective }
          })
        ).rejects.toThrow("Captured title configuration");
        expect(start.mock.calls[0]![0]!.sessionTitleWorkerConfig).toMatchObject(
          {
            executablePath: helperBackend!.executable,
            maxAttempts: expected,
            model: config.session_title.model.id
          }
        );
        expect(constructed.postgres).toMatchObject({
          user: "fixture-user",
          password: "fixture-password",
          adminUrl: "postgresql://127.0.0.1:5432/postgres"
        });
        expect(constructed.recordedEmbedding).toMatchObject({
          url: "http://127.0.0.1:8080",
          token: "fixture-embedding-token"
        });
        expect(constructed.codexAuthJsonPath).toBe(
          harness === "codex" ? codingPath : helperPath
        );
        const helper = runtime.processExecution.helperProcessBackend!;
        const index = mocks.createBackend.mock.calls.findIndex(
          ([options]) =>
            (options as DockerProcessExecutionOptions).codexAuthorityFile ===
            helperPath
        );
        const native = await (mocks.createBackend.mock.results[index]!
          .value as Promise<{
          spawn: { mockReturnValue(handle: ProcessExecutionHandle): void };
        }>);
        let cleanup!: () => void;
        const terminal = new Promise<void>((resolve) => {
          cleanup = resolve;
        });
        native.spawn.mockReturnValue({
          terminal
        } as unknown as ProcessExecutionHandle);
        const request = {
          executable: helperBackend!.executable,
          args: [],
          cwd: "/role/work",
          env: {}
        };
        const releaseFirst = await helper.acquire!();
        helper.spawn(request);
        expect(() => helper.spawn(request)).toThrow("authority admission");
        let secondAdmitted = false;
        const second = helper.acquire!().then((release) => {
          secondAdmitted = true;
          return release;
        });
        const releasing = releaseFirst();
        await Promise.resolve();
        expect(secondAdmitted).toBe(false);
        cleanup();
        await releasing;
        const releaseSecond = await second;
        expect(secondAdmitted).toBe(true);
        await releaseSecond();
      } finally {
        await runtime.close();
      }
    }
  );

  it("binds controlled resume to the original profile and preserves native resumes", async () => {
    const input = await fixture();
    await assertContainerResumeBinding(input.root);
    await expect(
      assertContainerResumeBinding(input.root, "a".repeat(64))
    ).rejects.toThrow("original container profile");
    await writeContainerRunBinding(input.root, "a".repeat(64));
    await assertContainerResumeBinding(input.root, "a".repeat(64));
    await expect(assertContainerResumeBinding(input.root)).rejects.toThrow(
      "binding mismatch"
    );
    await expect(
      assertContainerResumeBinding(input.root, "b".repeat(64))
    ).rejects.toThrow("binding mismatch");
    await expect(
      writeContainerRunBinding(input.root, "b".repeat(64))
    ).rejects.toThrow();
  });
  it("separates frozen profile from operational auth flags", () => {
    expect(
      extractExperienceReplayContainerArguments([
        "run",
        "--config",
        "native.json",
        "--container-profile",
        "profile.json",
        "--auth-grants",
        "private.json"
      ])
    ).toEqual({
      argv: ["run", "--config", "native.json"],
      profilePath: "profile.json",
      authDescriptorPath: "private.json"
    });
    expect(() =>
      extractExperienceReplayContainerArguments([
        "run",
        "--container-profile",
        "profile.json"
      ])
    ).toThrow("supplied together");
  });

  it.each(["codex", "claude"] as const)(
    "prepares %s source-only containment without starting product services or helpers",
    async (harness) => {
      const input = await fixture(harness);
      const runtime = await prepareExperienceReplayContainerRuntime({
        ...input,
        kind: "oracle_corpus_qualification",
        environment: {
          ...input.environment,
          KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST: "unused-for-source-only"
        }
      });
      expect(mocks.prepareServices.mock.calls[0]?.[0]).toBeUndefined();
      expect(mocks.createBackend).toHaveBeenCalledTimes(
        harness === "codex" ? 1 : 0
      );
      expect(mocks.createTokenizer.mock.calls[0]?.[0]).toMatchObject({
        network: "none",
        executable: "/usr/local/bin/llama-tokenize"
      });
      if (harness === "codex")
        expect(runtime.processExecution.codingAuthAuthorityFile).toBe(
          "/synthetic-independent-authority/auth.json"
        );
      expect(runtime.processExecution.helperProcessBackend).toBeUndefined();
      expect(mocks.release).not.toHaveBeenCalled();
      const privateParent = runtime.processExecution.harborPrivateTemp!;
      expect(path.relative(input.config.output_dir, privateParent)).toMatch(
        /^\.\./u
      );
      expect((await lstat(privateParent)).mode & 0o777).toBe(0o700);
      const controller = (await readdir(input.root)).find((name) =>
        name.startsWith("container-controller-")
      )!;
      const pointerPath = path.join(
        input.root,
        controller,
        "harbor-private-workspace.json"
      );
      expect(JSON.parse(await readFile(pointerPath, "utf8"))).toEqual({
        schemaVersion: "koed-tb4-harbor-private-workspace-v1",
        privateParent
      });
      expect((await lstat(pointerPath)).mode & 0o777).toBe(0o600);
      await runtime.close();
      await expect(lstat(privateParent)).rejects.toMatchObject({
        code: "ENOENT"
      });
      expect(mocks.tokenizerClose).toHaveBeenCalledTimes(1);
      expect(mocks.release).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["codex", "claude"] as const)(
    "retains %s authority and external quarantine when a native attempt lacks cleanup proof",
    async (harness) => {
      const input = await fixture(harness);
      const runtime = await prepareExperienceReplayContainerRuntime({
        ...input,
        kind: "cold_baseline"
      });
      await writeFile(
        path.join(
          runtime.processExecution.harborPrivateTemp!,
          "cleanup-required"
        ),
        "synthetic pending cleanup"
      );
      await expect(runtime.close()).rejects.toThrow(
        "coding authority retained"
      );
      expect(
        (await lstat(runtime.processExecution.harborPrivateTemp!)).isDirectory()
      ).toBe(true);
      expect(mocks.serviceClose).toHaveBeenCalledTimes(1);
      expect(mocks.release).not.toHaveBeenCalled();
      const directory = (await readdir(input.root)).find((value) =>
        value.startsWith("container-controller-")
      )!;
      expect(
        JSON.parse(
          await readFile(
            path.join(input.root, directory, "container-attestations.json"),
            "utf8"
          )
        )
      ).toMatchObject({
        cleanupConfirmed: false,
        harborPrivateWorkspace: {
          privateParent: runtime.processExecution.harborPrivateTemp!,
          removed: false
        }
      });
    }
  );

  it.each(["", " ", "https://172.20.1.2", "8.8.8.8", "127.0.0.1"])(
    "rejects invalid explicit bridge host %j before grants or container allocation",
    async (host) => {
      const input = await fixture();
      await expect(
        prepareExperienceReplayContainerRuntime({
          ...input,
          kind: "oracle_seeded_campaign",
          environment: {
            ...input.environment,
            KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST: host
          }
        })
      ).rejects.toThrow("private IPv4 or host.docker.internal");
      expect(mocks.resolveGrants).not.toHaveBeenCalled();
      expect(mocks.prepareServices).not.toHaveBeenCalled();
      expect(mocks.createBackend).not.toHaveBeenCalled();
    }
  );

  it("rejects a temporary root beneath retained output before native admission", async () => {
    const input = await fixture();
    vi.stubEnv("TMPDIR", input.root);
    await expect(
      prepareExperienceReplayContainerRuntime({
        ...input,
        kind: "cold_baseline"
      })
    ).rejects.toThrow("overlaps retained output");
    expect(mocks.prepareServices).not.toHaveBeenCalled();
    expect(mocks.createBackend).not.toHaveBeenCalled();
    expect(
      (await readdir(input.root)).some((name) =>
        name.startsWith("koed-tb4-harbor-private-")
      )
    ).toBe(false);
  });

  it("retains the external workspace and coding authority when workspace privacy changes", async () => {
    const input = await fixture();
    const runtime = await prepareExperienceReplayContainerRuntime({
      ...input,
      kind: "cold_baseline"
    });
    const privateParent = runtime.processExecution.harborPrivateTemp!;
    await chmod(privateParent, 0o755);
    await expect(runtime.close()).rejects.toThrow("coding authority retained");
    expect((await lstat(privateParent)).isDirectory()).toBe(true);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("retains authority and cleans known services when setup cleanup is uncertain", async () => {
    const input = await fixture();
    mocks.createBackend.mockRejectedValueOnce(
      new ControlledProcessLaunchError(
        "b".repeat(64),
        "synthetic-created-container",
        Promise.reject(new Error("synthetic cleanup uncertainty"))
      )
    );
    await expect(
      prepareExperienceReplayContainerRuntime({
        ...input,
        kind: "cold_baseline"
      })
    ).rejects.toThrow("setup/cleanup failed");
    expect(mocks.serviceClose).toHaveBeenCalledTimes(1);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("retains authority when service admission cannot prove cleanup", async () => {
    const input = await fixture();
    mocks.prepareServices.mockRejectedValueOnce(
      new ContainerServicesAdmissionError("CLEANUP_REQUIRED", true)
    );
    await expect(
      prepareExperienceReplayContainerRuntime({
        ...input,
        kind: "cold_baseline"
      })
    ).rejects.toThrow("setup/cleanup failed");
    expect(mocks.release).not.toHaveBeenCalled();
    const directory = (await readdir(input.root)).find((value) =>
      value.startsWith("container-controller-")
    )!;
    expect(
      JSON.parse(
        await readFile(
          path.join(input.root, directory, "container-attestations.json"),
          "utf8"
        )
      )
    ).toMatchObject({ cleanupConfirmed: false });
  });

  it("uses default Codex containment when the native harness is omitted", async () => {
    const input = await fixture();
    const config = {
      ...input.config,
      coding_agent: { ...input.config.coding_agent, harness: undefined }
    };
    const runtime = await prepareExperienceReplayContainerRuntime({
      ...input,
      config,
      kind: "cold_baseline"
    });
    expect(mocks.createBackend).toHaveBeenCalledTimes(1);
    expect(runtime.processExecution.codingAuthAuthorityFile).toBe(
      "/synthetic-independent-authority/auth.json"
    );
    await runtime.close();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("rejects shared-grant concurrency and unproven binaries before model admission", async () => {
    const input = await fixture();
    await expect(
      prepareExperienceReplayContainerRuntime({
        ...input,
        config: { ...input.config, concurrency: 2 },
        kind: "cold_baseline"
      })
    ).rejects.toThrow("concurrency1");
    input.profile.runtime.binaries.codex.sha256 = "f".repeat(64);
    await writeFile(input.profilePath, JSON.stringify(input.profile));
    await expect(
      prepareExperienceReplayContainerRuntime({
        ...input,
        kind: "cold_baseline"
      })
    ).rejects.toThrow("lacks proof");
    expect(mocks.createBackend).not.toHaveBeenCalled();
  });
});
