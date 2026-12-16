import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rmdir,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { resolveDockerBridgeHost } from "./bridge.js";
import {
  createDockerProcessExecutionBackend,
  createLeasedProcessExecutionBackend,
  createPersistentContainerExecution,
  withProcessExecutionBackend,
  withProcessExecutionLease,
  ControlledProcessLaunchError,
  CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256,
  type ProcessExecutionAttestation,
  type ProcessExecutionBackend,
  type ProcessExecutionHandle
} from "@koed-labs/mcp-server/process-execution";
import { listCodexAppServerModels } from "@koed-labs/mcp-server/runtime-contracts";
import { containerRuntimeManifestSchema } from "../benchmark/runtime-manifest.js";
import { namespaceSandboxProfile } from "../benchmark/codex-seccomp-profile.js";
import {
  BenchmarkAuthPool,
  resolveBenchmarkAuthGrants,
  parseBenchmarkClaudeOAuthToken
} from "../benchmark/auth-descriptor.js";
import {
  containerServiceProfileSchema,
  ContainerServicesAdmissionError,
  prepareContainerServices,
  startContainerTrialRedis,
  type ContainerServicesHandle
} from "../benchmark/container-services.js";
import { repositoryProvenance } from "../benchmark/provenance.js";
import { EXPERIENCE_REPLAY_REPOSITORY_ROOT } from "./preflight.js";
import type {
  ExperienceReplayRunPlan,
  ResolvedExperienceReplayConfig
} from "./core/index.js";
import type { ExperienceReplayProcessExecution } from "./recorded-runtime.js";
import { assertNoSymlinkComponents } from "./artifacts.js";

const pathsOverlap = (left: string, right: string): boolean => {
  const contains = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!relative.startsWith(`..${path.sep}`) &&
        relative !== ".." &&
        !path.isAbsolute(relative))
    );
  };
  return contains(left, right) || contains(right, left);
};

const grantId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u);
const profileBindingFile = "container-runtime-binding.json";

export const assertContainerResumeBinding = async (
  runDirectory: string,
  profileSha256?: string
): Promise<void> => {
  let binding: unknown;
  try {
    binding = JSON.parse(
      await readFile(path.join(runDirectory, profileBindingFile), "utf8")
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !profileSha256)
      return;
    throw new Error(
      "Controlled resume requires its original container profile binding",
      { cause: error }
    );
  }
  const expected = z
    .strictObject({
      schemaVersion: z.literal("koed-tb4-container-binding-v1"),
      profileSha256: z.string().regex(/^[a-f0-9]{64}$/u)
    })
    .parse(binding);
  if (expected.profileSha256 !== profileSha256)
    throw new Error("Resume container profile binding mismatch");
};

export const writeContainerRunBinding = async (
  runDirectory: string,
  profileSha256: string
): Promise<void> => {
  if (!/^[a-f0-9]{64}$/u.test(profileSha256))
    throw new Error("Invalid container profile binding hash");
  await writeFile(
    path.join(runDirectory, profileBindingFile),
    `${JSON.stringify({ schemaVersion: "koed-tb4-container-binding-v1", profileSha256 })}\n`,
    { mode: 0o600, flag: "wx" }
  );
};
export const experienceReplayContainerProfileSchema = z.strictObject({
  schema_version: z.literal("koed-experience-replay-container-profile-v1"),
  runtime: containerRuntimeManifestSchema,
  auth_grants: z.strictObject({
    coding: z
      .strictObject({
        harness: z.enum(["codex", "claude"]),
        id: grantId,
        max_concurrent_readers: z.number().int().min(2).max(4).optional()
      })
      .refine(
        (coding) =>
          coding.max_concurrent_readers === undefined ||
          coding.harness === "claude",
        "Shared coding readers require Claude"
      ),
    helpers: z
      .strictObject({ harness: z.literal("codex"), id: grantId })
      .optional()
  }),
  service_profile: containerServiceProfileSchema.optional()
});

export const extractExperienceReplayContainerArguments = (
  argv: readonly string[]
) => {
  const remaining: string[] = [];
  let profilePath: string | undefined;
  let authDescriptorPath: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!;
    if (value !== "--container-profile" && value !== "--auth-grants") {
      remaining.push(value);
      continue;
    }
    const supplied = argv[++index];
    if (!supplied || supplied.startsWith("--"))
      throw new Error("Container profile/auth descriptor requires a path");
    if (value === "--container-profile") {
      if (profilePath) throw new Error("Duplicate --container-profile");
      profilePath = supplied;
    } else {
      if (authDescriptorPath) throw new Error("Duplicate --auth-grants");
      authDescriptorPath = supplied;
    }
  }
  if (Boolean(profilePath) !== Boolean(authDescriptorPath))
    throw new Error(
      "--container-profile and operational --auth-grants must be supplied together"
    );
  return { argv: remaining, profilePath, authDescriptorPath };
};

export interface ExperienceReplayContainerRuntime {
  profileSha256: string;
  environment: Readonly<NodeJS.ProcessEnv>;
  processExecution: ExperienceReplayProcessExecution;
  listModels: typeof listCodexAppServerModels;
  close(): Promise<void>;
}

/** Host-only orchestration; all model processes use socket-free child containers. */
export const prepareExperienceReplayContainerRuntime = async (input: {
  profilePath: string;
  authDescriptorPath: string;
  config: ResolvedExperienceReplayConfig;
  kind: ExperienceReplayRunPlan["kind"];
  environment: Readonly<NodeJS.ProcessEnv>;
  signal?: AbortSignal;
}): Promise<ExperienceReplayContainerRuntime> => {
  const bytes = await readFile(input.profilePath, "utf8");
  const profile = experienceReplayContainerProfileSchema.parse(
    JSON.parse(bytes)
  );
  const profileSha256 = createHash("sha256").update(bytes).digest("hex");
  const config = input.config;
  const codingHarness = config.coding_agent.harness ?? "codex";
  if (profile.auth_grants.coding.harness !== codingHarness)
    throw new Error("Container coding grant harness mismatch");
  const cold = input.kind === "cold_baseline";
  const qualification = input.kind === "oracle_corpus_qualification";
  const product = !cold && !qualification;
  if (
    product &&
    input.environment.KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST !== undefined
  )
    resolveDockerBridgeHost(
      input.environment.KOED_EXPERIENCE_REPLAY_DOCKER_BRIDGE_HOST
    );
  if (
    (codingHarness === "codex" || product) &&
    profile.runtime.binaries.codex.sha256 !==
      CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256
  )
    throw new Error(
      "Native authority write policy lacks proof for this Codex binary"
    );
  if (config.concurrency !== 1)
    throw new Error(
      "Controlled TB4 currently requires coding concurrency1 and independent coding/helper grants"
    );
  if (product && (!profile.service_profile || !profile.auth_grants.helpers))
    throw new Error(
      "Controlled product replay requires pinned services and an independent helper grant"
    );
  if (profile.auth_grants.helpers?.id === profile.auth_grants.coding.id)
    throw new Error(
      "Coding and nested helper processes require distinct grants"
    );
  const actual = await repositoryProvenance(EXPERIENCE_REPLAY_REPOSITORY_ROOT);
  if (
    profile.runtime.source.repository_commit !== actual.repository_commit ||
    profile.runtime.source.repository_fingerprint !==
      actual.source_fingerprint ||
    profile.runtime.source.execution_fingerprint !==
      actual.execution_fingerprint
  )
    throw new Error("Container runtime source/build provenance mismatch");
  if (
    profile.runtime.binaries.codex.sha256 !==
      config.codex_cli.container_sha256 ||
    profile.runtime.binaries.code_mode_host.sha256 !==
      config.codex_cli.container_code_mode_host_sha256 ||
    (!cold &&
      profile.runtime.binaries.tokenizer.sha256 !==
        config.embedding.tokenizer_binary_sha256)
  )
    throw new Error("Container runtime native binary pin mismatch");
  const refs: Partial<Record<"codex" | "claude", string[]>> = {
    [profile.auth_grants.coding.harness]: [profile.auth_grants.coding.id]
  };
  if (product)
    refs.codex = [...(refs.codex ?? []), profile.auth_grants.helpers!.id];
  const grants = await resolveBenchmarkAuthGrants(
    input.authDescriptorPath,
    refs
  );
  const coding = grants.find(
    (grant) => grant.id === profile.auth_grants.coding.id
  )!;
  if (
    coding.maxConcurrentReaders !==
    profile.auth_grants.coding.max_concurrent_readers
  )
    throw new Error(
      "Coding authority reader policy differs from the frozen profile"
    );
  const codingPool = new BenchmarkAuthPool([coding]);
  let codingLease: Awaited<ReturnType<BenchmarkAuthPool["tryAcquire"]>>;
  const environment: NodeJS.ProcessEnv = { ...input.environment };
  environment.KOED_BENCHMARK_DOCKER_RUN_LABEL = profileSha256;
  delete environment.OPENAI_API_KEY;
  delete environment.ANTHROPIC_API_KEY;
  delete environment.CLAUDE_CODE_OAUTH_TOKEN;
  if (coding.harness === "codex")
    environment.KOED_EXPERIENCE_REPLAY_CODEX_AUTH_JSON_PATH = coding.path;
  else
    environment.KOED_EXPERIENCE_REPLAY_CLAUDE_OAUTH_TOKEN =
      parseBenchmarkClaudeOAuthToken(await readFile(coding.path, "utf8"));
  let services: ContainerServicesHandle | undefined;
  const handles = new Set<ProcessExecutionHandle>();
  const attestations: ProcessExecutionAttestation[] = [];
  let tokenizer:
    | Awaited<ReturnType<typeof createPersistentContainerExecution>>
    | undefined;
  let closing: Promise<void> | undefined;
  let admissionCleanupUncertain = false;
  await mkdir(config.output_dir, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(
    path.join(config.output_dir, "container-controller-")
  );
  const temporaryParent = path.resolve(os.tmpdir());
  await assertNoSymlinkComponents(temporaryParent);
  await assertNoSymlinkComponents(config.output_dir);
  const harborPrivateTemp = await mkdtemp(
    path.join(temporaryParent, "koed-tb4-harbor-private-")
  );
  if (pathsOverlap(config.output_dir, harborPrivateTemp)) {
    await rmdir(harborPrivateTemp);
    throw new Error("Private Harbor temporary parent overlaps retained output");
  }
  try {
    await writeFile(
      path.join(directory, "harbor-private-workspace.json"),
      `${JSON.stringify({ schemaVersion: "koed-tb4-harbor-private-workspace-v1", privateParent: harborPrivateTemp })}\n`,
      { mode: 0o600, flag: "wx" }
    );
  } catch (error) {
    await rmdir(harborPrivateTemp);
    throw error;
  }
  const context = {
    planId: profileSha256,
    jobId: "harbor-controller",
    jobDirectory: directory,
    dockerBinary:
      input.environment.KOED_EXPERIENCE_REPLAY_DOCKER_BINARY ??
      "/usr/bin/docker",
    signal: input.signal
  };
  const close = () =>
    (closing ??= (async () => {
      const failures: unknown[] = [];
      let privateParentRemoved = false;
      try {
        await assertNoSymlinkComponents(harborPrivateTemp);
        const info = await lstat(harborPrivateTemp);
        if (
          !info.isDirectory() ||
          info.uid !== process.getuid?.() ||
          (info.mode & 0o077) !== 0
        )
          throw new Error("Private Harbor temporary parent ownership changed");
        if ((await readdir(harborPrivateTemp)).length !== 0)
          failures.push(
            new Error(
              "Primary Harbor cleanup receipt is missing or quarantined"
            )
          );
        else {
          // Atomic empty-directory removal never deletes a concurrent native workspace.
          await rmdir(harborPrivateTemp);
          privateParentRemoved = true;
        }
      } catch (error) {
        failures.push(error);
      }
      if (admissionCleanupUncertain)
        failures.push(
          new Error("Native process admission cleanup requires reconciliation")
        );
      for (const handle of handles) {
        try {
          await handle.close();
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await tokenizer?.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        await services?.close();
      } catch (error) {
        failures.push(error);
      }
      await writeFile(
        path.join(directory, "container-attestations.json"),
        `${JSON.stringify({ schemaVersion: "koed-tb4-controlled-runtime-evidence-v1", profileSha256, repository: actual, nativeCredentialCustody: coding.maxConcurrentReaders === undefined ? "independent-benchmark-authority-full-process-lease" : "benchmark-static-oauth-bounded-shared-readers", ...(coding.maxConcurrentReaders === undefined ? {} : { codingAuthorityMaxConcurrentReaders: coding.maxConcurrentReaders }), tokenizerImplementation: "pinned-llama-tokenize-container", containers: attestations, harborPrivateWorkspace: { privateParent: harborPrivateTemp, removed: privateParentRemoved }, cleanupConfirmed: failures.length === 0 })}\n`,
        { mode: 0o600 }
      );
      if (failures.length)
        throw new AggregateError(
          failures,
          "Controlled TB4 cleanup requires reconciliation; coding authority retained"
        );
      await codingLease?.release();
    })());
  try {
    codingLease = await codingPool.tryAcquire(
      { [coding.harness]: 1 },
      { planId: profileSha256, jobId: "harbor-controller" }
    );
    if (!codingLease)
      throw new Error("Coding subscription authority is already leased");
    input.signal?.throwIfAborted();
    services = await prepareContainerServices(
      product ? profile.service_profile : undefined,
      context
    );
    const labels = {
      "koed.benchmark.run": profileSha256,
      "koed.benchmark.job": "harbor-controller"
    };
    const common = {
      dockerBinary: context.dockerBinary,
      image: profile.runtime.image,
      platform: profile.runtime.image.platform,
      artifactSha256: profile.runtime.source.artifact_sha256,
      artifactLabel: "koed.benchmark.artifact-sha256",
      seccompProfile: namespaceSandboxProfile(profile.runtime),
      labels,
      user: `${process.getuid!()}:${process.getgid!()}`,
      cpus: 2,
      memoryBytes: 4 * 1024 ** 3,
      pidsLimit: 256,
      onAttestation: (proof: ProcessExecutionAttestation) => {
        attestations.push(proof);
      }
    };
    const backendFor = async (
      grant: typeof coding,
      role: string
    ): Promise<ProcessExecutionBackend> => {
      const roleRoot = path.join(directory, role);
      await mkdir(roleRoot, { mode: 0o700 });
      const backend = await createDockerProcessExecutionBackend({
        ...common,
        namePrefix: `koed-tb4-${role}`,
        executable: profile.runtime.binaries.codex.path,
        nativeBinarySha256: profile.runtime.binaries.codex.sha256,
        binaryLabel: "koed.benchmark.binary-sha256.codex",
        cwd: "/role/work",
        network: services!.networkName,
        codexAuthorityFile: grant.path,
        roleStateRoot: roleRoot,
        isolationEnvironment: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: "/role/home",
          CODEX_HOME: "/role/codex",
          TMPDIR: "/role/tmp",
          LANG: "C.UTF-8"
        },
        mounts: [],
        environmentAllowlist: ["PATH", "HOME", "CODEX_HOME", "TMPDIR", "LANG"]
      });
      return {
        isolation: backend.isolation,
        spawn(request) {
          const handle = backend.spawn(request);
          handles.add(handle);
          void handle.terminal.then(
            () => handles.delete(handle),
            () => undefined
          );
          return handle;
        }
      };
    };
    const primaryBackend =
      coding.harness === "codex"
        ? createLeasedProcessExecutionBackend(
            await backendFor(coding, "preflight"),
            () => Promise.resolve({ release: () => Promise.resolve() })
          )
        : undefined;
    const processExecution: ExperienceReplayProcessExecution = {};
    processExecution.harborPrivateTemp = harborPrivateTemp;
    processExecution.dockerRunLabel = profileSha256;
    if (coding.harness === "codex")
      processExecution.codingAuthAuthorityFile = coding.path;
    if (!cold) {
      const modelPath =
        profile.service_profile?.embedding.model_path ??
        environment.KOED_EXPERIENCE_REPLAY_TOKENIZER_MODEL_PATH;
      if (!modelPath)
        throw new Error("Exact tokenizer requires its pinned model asset path");
      tokenizer = await createPersistentContainerExecution({
        ...common,
        namePrefix: "koed-tb4-tokenizer",
        executable: profile.runtime.binaries.tokenizer.path,
        nativeBinarySha256: profile.runtime.binaries.tokenizer.sha256,
        binaryLabel: "koed.benchmark.binary-sha256.tokenizer",
        cwd: "/tmp",
        network: "none",
        mounts: [
          {
            source: modelPath,
            target: "/models/embedding.gguf",
            readOnly: true
          }
        ],
        environmentAllowlist: ["PATH", "LANG", "LC_ALL"]
      });
      processExecution.tokenizerContainerExecution = {
        process: tokenizer,
        executable: profile.runtime.binaries.tokenizer.path,
        modelPath: "/models/embedding.gguf",
        cwd: "/tmp"
      };
    }
    if (product) {
      environment.MEMORY_CODEX_APP_SERVER_BINARY =
        profile.runtime.binaries.codex.path;
      const helper = grants.find(
        (grant) => grant.id === profile.auth_grants.helpers!.id
      )!;
      if (coding.harness === "claude")
        environment.KOED_EXPERIENCE_REPLAY_CODEX_AUTH_JSON_PATH = helper.path;
      const pool = new BenchmarkAuthPool([helper]);
      processExecution.helperProcessBackend =
        createLeasedProcessExecutionBackend(
          await backendFor(helper, "helper"),
          async () => {
            while (true) {
              input.signal?.throwIfAborted();
              const lease = await pool.tryAcquire(
                { codex: 1 },
                { planId: profileSha256, jobId: "harbor-helper" }
              );
              if (lease) return lease;
              await pool.waitForAvailability([{ codex: 1 }], input.signal);
            }
          }
        );
      const database = new URL(services.hostEnvironment.DATABASE_URL!);
      environment.KOED_EXPERIENCE_REPLAY_POSTGRES_USER = decodeURIComponent(
        database.username
      );
      environment.KOED_EXPERIENCE_REPLAY_POSTGRES_PASSWORD = decodeURIComponent(
        database.password
      );
      database.username = "";
      database.password = "";
      database.pathname = "/postgres";
      environment.KOED_EXPERIENCE_REPLAY_POSTGRES_ADMIN_URL = database.href;
      environment.KOED_EXPERIENCE_REPLAY_EMBEDDING_URL =
        services.hostEnvironment.EMBEDDING_SERVICE_URL;
      environment.KOED_EXPERIENCE_REPLAY_EMBEDDING_TOKEN =
        services.hostEnvironment.EMBEDDING_SERVICE_TOKEN;
      processExecution.productRuntimeDependencies = {
        startRedis: () =>
          startContainerTrialRedis({
            profile: profile.service_profile!,
            networkName: services!.networkName,
            context
          })
      };
      processExecution.databaseArchive = services.databaseArchive;
    }
    const modelBackend =
      primaryBackend ?? processExecution.helperProcessBackend;
    return {
      profileSha256,
      environment,
      processExecution,
      listModels: modelBackend
        ? (request, timeoutMs) =>
            withProcessExecutionBackend(modelBackend, () =>
              withProcessExecutionLease(
                () => listCodexAppServerModels(request, timeoutMs),
                modelBackend
              )
            )
        : listCodexAppServerModels,
      close
    };
  } catch (error) {
    if (
      error instanceof ContainerServicesAdmissionError &&
      error.cleanupRequired
    )
      admissionCleanupUncertain = true;
    if (error instanceof ControlledProcessLaunchError) {
      try {
        await error.cleanup;
      } catch {
        admissionCleanupUncertain = true;
      }
    }
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Controlled TB4 setup/cleanup failed",
        { cause: cleanupError }
      );
    }
    throw error;
  }
};
