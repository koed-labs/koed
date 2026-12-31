import * as shared from "@koed-labs/shared";
import * as admission from "./native-payload-admission.js";
import * as switching from "./embedding-switch.js";
import {
  availableSwitchTargets,
  previewEmbeddingSwitch,
  type SwitchTarget
} from "./embedding-switch.js";
import { resolveKoedRuntimeOwner } from "./app-runtime.js";
import { environmentWithRepoEnv } from "./env-file.js";
import { createAccelerationManagement } from "./acceleration-management.js";
import * as migration from "./mlx-migration.js";
import { localMlxRule, mlxModelKey } from "@koed-labs/shared";
import {
  resolveLocalModelManifest,
  installLocalModel
} from "./local-models-runtime.js";
import {
  collectLocalEmbeddingRuntimeStatus,
  localEmbeddingEnv,
  resolveLocalEmbeddingRuntimePaths
} from "./local-embedding-runtime.js";
import {
  calculateRuntimeRequirements,
  resolveEffectiveRuntimeConfig
} from "./effective-runtime-config.js";
import * as metal from "./metal-device.js";
import * as os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalArtifactJson } from "./artifact-canonical-json.mjs";
import * as download from "./bounded-download.js";
import {
  nativeDigest,
  verifyNativePayload
} from "./native-payload-admission.js";
import * as catalogModule from "./native-runtime-catalog.js";
import * as preferences from "./config.js";
import {
  readNativeSelection,
  payloadRoot,
  activateNativeSelection,
  currentNativeId
} from "./native-selection.js";
import * as transition from "./mac-cpu-transition.js";
import * as bundle from "./mlx-model-bundle.js";
import * as validation from "./runtime-release-validation.js";
import * as command from "./native-validation-process.js";
import * as assets from "./runtime-release-assets.js";
import { resolveKoedServerPaths } from "./paths.js";
import {
  collectReleaseRuntimeStatus,
  plannedNativeCore,
  installReleaseRuntime,
  resolveSelectedCoreForStart
} from "./runtime-release.js";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  release: vi.fn(() => "23.0.0")
}));

let temp: string;
let platform: PropertyDescriptor;
let arch: PropertyDescriptor;
beforeEach(() => {
  temp = mkdtempSync(resolve(realpathSync(tmpdir()), "koed-mac-release-"));
  platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  arch = Object.getOwnPropertyDescriptor(process, "arch")!;
  Object.defineProperty(process, "platform", {
    value: "darwin",
    configurable: true
  });
  Object.defineProperty(process, "arch", {
    value: "arm64",
    configurable: true
  });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "arch", arch);
  vi.mocked(os.release).mockReturnValue("23.0.0");
  vi.restoreAllMocks();
  rmSync(temp, { recursive: true, force: true });
});

function fixture(
  version: string,
  options: {
    mlx?: boolean;
    omit?: string;
    extraDir?: string;
    nonExecutable?: string;
    extraFiles?: Record<string, Buffer>;
  } = {}
) {
  const source = resolve(temp, `source-${version}`),
    root = resolve(source, "koed-runtime");
  const macho = Buffer.alloc(16);
  macho.writeUInt32LE(0xfeedfacf, 0);
  macho.writeUInt32LE(0x0100000c, 4);
  macho.writeUInt32LE(2, 12);
  const dylib = Buffer.from(macho);
  dylib.writeUInt32LE(6, 12);
  const files: Record<string, Buffer> = {
    ...Object.fromEntries(
      ["postgres", "initdb", "pg_ctl", "psql", "pg_dump", "pg_restore"].map(
        (name) => [`postgres/bin/${name}`, macho]
      )
    ),
    "postgres/lib/vector.so": dylib,
    "postgres/lib/pgcrypto.so": dylib,
    ...(options.mlx
      ? {
          "mlx/koed-mlx-server": macho,
          "mlx/mlx.metallib": Buffer.from("MTLB")
        }
      : {
          "llama.cpp/metal/llama-server": macho,
          "llama.cpp/llama-server": Buffer.from("#!/bin/sh\n")
        }),
    ...options.extraFiles
  };
  if (options.omit) delete files[options.omit];
  for (const [name, content] of Object.entries(files)) {
    const path = resolve(root, name);
    mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o755 });
    writeFileSync(path, content, {
      mode:
        name === "mlx/mlx.metallib" ||
        name === options.nonExecutable ||
        name in (options.extraFiles ?? {})
          ? 0o644
          : 0o755
    });
  }
  if (options.extraDir)
    mkdirSync(resolve(root, options.extraDir), {
      recursive: true,
      mode: 0o755
    });
  const inventory: Record<string, unknown>[] = [];
  function walk(directory: string) {
    for (const name of readdirSync(directory).sort()) {
      const path = resolve(directory, name),
        key = relative(root, path),
        stat = lstatSync(path);
      if (stat.isDirectory()) {
        inventory.push({
          path: key,
          type: "directory",
          mode: stat.mode & 0o777
        });
        walk(path);
      } else {
        const bytes = readFileSync(path);
        inventory.push({
          path: key,
          type: "file",
          mode: stat.mode & 0o777,
          bytes: bytes.length,
          sha256: nativeDigest(bytes)
        });
      }
    }
  }
  walk(root);
  const recipe = { version },
    recipeId = nativeDigest(canonicalArtifactJson(recipe));
  const target = {
    platform: "macos",
    architecture: "arm64",
    minimumVersion: options.mlx ? "26.0" : "14.0"
  };
  const contracts = { layout: 1, postgres: 1, embedding: 1 };
  const components = {
    postgres: { major: 17, version: "17.6" },
    pgvector: { version: "0.8.3" },
    ...(options.mlx
      ? {
          swiftMlx: {
            version: "0.33.0",
            embedders: "3.33.0",
            shaderSha256: nativeDigest(Buffer.from("MTLB"))
          }
        }
      : { llamaCpp: { version: "b10514" } })
  };
  const manifest = Buffer.from(
    canonicalArtifactJson({
      schemaVersion: 1,
      kind: "core",
      recipe,
      recipeId,
      runtimeVersion: version,
      target,
      contracts,
      components,
      inventory
    }) + "\n"
  );
  writeFileSync(resolve(root, "native-core-manifest.json"), manifest, {
    mode: 0o644
  });
  const archive = resolve(temp, `core-${version}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "-C", source, "koed-runtime"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" }
  });
  const bytes = readFileSync(archive);
  const core = {
    recipeId,
    runtimeVersion: version,
    target,
    contracts,
    components,
    url: `https://github.com/koed-labs/koed/releases/download/native-core-${recipeId}/koed-native-core-${recipeId}-macos-arm64.tar.gz`,
    sha256: nativeDigest(bytes),
    archiveBytes: statSync(archive).size,
    manifestSha256: nativeDigest(manifest),
    expandedBytes:
      manifest.length +
      Object.values(files).reduce((n, value) => n + value.length, 0)
  };
  const catalog = catalogModule.selectNativeRuntimeCatalog(
    {
      schemaVersion: 2,
      linux: null,
      macos: { schemaVersion: 1, minimumCoreVersion: "1.0.0", core, cuda: null }
    },
    "darwin",
    "arm64"
  );
  return { archive, catalog, root };
}

describe("synthetic macOS release lifecycle", () => {
  it("accepts generated processing defaults but rejects custom query, chunk and database settings", () => {
    expect(
      migration.canonicalProcessing({
        EMBEDDING_MAX_TOKENS: "4096",
        EMBEDDING_QUERY_INSTRUCTION_ENABLED: "true",
        EMBEDDING_LLAMA_N_CTX: "8192",
        MEMORY_EVENT_MAX_TOKENS: "2048"
      })
    ).toBe(true);
    expect(
      migration.canonicalProcessing({ EMBEDDING_QUERY_INSTRUCTION: "custom" })
    ).toBe(false);
    expect(
      migration.canonicalProcessing({ EMBEDDING_MAX_TOKENS: "2048" })
    ).toBe(false);
    expect(
      migration.standardMigrationDatabase({ KOED_POSTGRES_BIN_DIR: "/custom" })
    ).toBe(false);
  });
  function cachedMlx(paths: ReturnType<typeof resolveKoedServerPaths>) {
    const manifest = bundle.mlxManifest(paths.modelsDir);
    mkdirSync(manifest.modelPath, { recursive: true });
    const status = {
      manifest,
      modelPath: manifest.modelPath,
      state: "installed" as const,
      message: "Verified"
    };
    const check = vi.spyOn(bundle, "mlxBundleStatus").mockResolvedValue(status);
    const install = vi
      .spyOn(bundle, "installMlxBundle")
      .mockResolvedValue({ ...status, ok: true });
    const probe = vi
      .spyOn(command, "nativeCommand")
      .mockImplementation(async (_, args) =>
        args[0] === "--validate"
          ? "Swift MLX Metal inference verified"
          : "Metal0: synthetic"
      );
    return { manifest, check, install, probe };
  }
  function pairedMac() {
    const source = fixture("1.0.0"),
      target = fixture("1.1.0", { mlx: true });
    const gguf = source.catalog.core,
      swift = target.catalog.core;
    const host = { cpu: "Apple M2", darwin: "25.6.0" };
    const paths = resolveKoedServerPaths({
      KOED_HOME: resolve(temp, "fresh"),
      KOED_REPO_ROOT: temp
    });
    const bundle = (freshInstall?: {
      enabled: boolean;
      exclusions: Partial<typeof host>[];
    }) =>
      catalogModule.selectNativeRuntimeCatalog(
        {
          schemaVersion: 2,
          linux: null,
          macos: {
            schemaVersion: 1,
            minimumCoreVersion: "1.0.0",
            core: gguf,
            cuda: null,
            mlx: { core: swift, qualifiedHosts: [host], freshInstall }
          }
        },
        "darwin",
        "arm64"
      );
    const catalog = bundle({ enabled: true, exclusions: [] });
    if (!("mlx" in catalog) || !catalog.mlx)
      throw new Error("Expected a Mac catalog with MLX");
    return {
      catalog,
      paths,
      host,
      gguf,
      swift: catalog.mlx.core,
      bundle,
      source,
      target
    };
  }
  it("offers both directions by default and requires fresh consent on a populated Mac", async () => {
    const { paths, host, source, target, gguf, swift } = pairedMac();
    const choices: SwitchTarget[] = ["mlx-metal", "gguf-metal", "gguf-cpu"];
    const grants = (["gguf-cpu", "gguf-metal"] as const).flatMap((key) => {
      const id = shared.embeddingContractId(key);
      return (["recall", "work"] as const).flatMap((use) => [
        { consumer: id, document: shared.localMlxEpoch, use },
        { consumer: shared.localMlxEpoch, document: id, use }
      ]);
    });
    let reviewed = shared.compileEmbeddingPolicy(grants);
    const buildCatalog = (targets?: SwitchTarget[]) =>
      catalogModule.selectNativeRuntimeCatalog(
        {
          schemaVersion: 2,
          linux: null,
          macos: {
            schemaVersion: 1,
            minimumCoreVersion: "1.0.0",
            core: gguf,
            cuda: null,
            mlx: {
              core: swift,
              qualifiedHosts: [],
              switches: targets?.map((destination) => ({
                ...host,
                target: destination,
                rule: reviewed.revision,
                sourceRecipeId:
                  destination === "mlx-metal" ? gguf.recipeId : swift.recipeId,
                targetRecipeId:
                  destination === "mlx-metal" ? swift.recipeId : gguf.recipeId
              }))
            }
          }
        },
        "darwin",
        "arm64"
      );
    const catalog = buildCatalog();
    vi.mocked(os.release).mockReturnValue(host.darwin);
    vi.spyOn(os, "cpus").mockReturnValue([{ model: host.cpu } as os.CpuInfo]);
    const catalogSpy = vi
      .spyOn(catalogModule, "getNativeRuntimeCatalog")
      .mockReturnValue(catalog);
    vi.spyOn(download, "fetchBounded").mockImplementation(async (url, dest) => {
      copyFileSync(url === swift.url ? target.archive : source.archive, dest);
    });
    vi.spyOn(command, "nativeCommand").mockImplementation(async (_path, args) =>
      args.includes("--validate")
        ? "Swift MLX Metal inference verified"
        : "Metal0: synthetic"
    );
    const environment = {
      KOED_HOME: paths.koedHome,
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const preview = (choice: SwitchTarget) =>
      previewEmbeddingSwitch(
        paths,
        environment,
        resolveKoedRuntimeOwner(),
        choice
      );
    await installReleaseRuntime(paths, { environment });
    const selected = () => readNativeSelection(paths, catalog)!;
    expect(selected().pin.recipeId).toBe(gguf.recipeId);
    expect(shared.releaseEmbeddingPolicy.revision).toBe(reviewed.revision);
    expect(availableSwitchTargets(paths, true)).toEqual([]);
    mkdirSync(paths.postgresDataDir, { recursive: true });
    writeFileSync(resolve(paths.postgresDataDir, "PG_VERSION"), "17");
    expect(availableSwitchTargets(paths, true)).toEqual(["mlx-metal"]);
    expect(availableSwitchTargets(paths, false)).toEqual([]);
    vi.mocked(os.release).mockReturnValue("24.6.0");
    expect(availableSwitchTargets(paths, true)).toEqual([]);
    expect((await preview("mlx-metal")).allowed).toBe(false);
    vi.mocked(os.release).mockReturnValue("26.1.2");
    expect(availableSwitchTargets(paths, true)).toEqual(["mlx-metal"]);
    catalogSpy.mockReturnValue(buildCatalog(choices));
    expect(availableSwitchTargets(paths, true)).toEqual([]);
    vi.mocked(os.release).mockReturnValue(host.darwin);
    expect(availableSwitchTargets(paths, true)).toEqual(["mlx-metal"]);
    catalogSpy.mockReturnValue(buildCatalog([]));
    expect(availableSwitchTargets(paths, true)).toEqual([]);
    catalogSpy.mockReturnValue(catalog);
    const manifest = bundle.mlxManifest(paths.modelsDir);
    mkdirSync(manifest.modelPath, { recursive: true });
    const model = resolve(paths.modelsDir, "Qwen3-Embedding-0.6B-Q8_0.gguf");
    writeFileSync(model, "fixture");
    const digest = admission.nativeFileDigest;
    vi.spyOn(admission, "nativeFileDigest").mockImplementation(
      (path, ...args) =>
        path.endsWith("/Qwen3-Embedding-0.6B-Q8_0.gguf")
          ? shared.resolveSupportedEmbeddingModelConfig("qwen3-0.6b")
              .defaultArtifactSha256
          : digest(path, ...args)
    );
    vi.spyOn(bundle, "mlxBundleStatus").mockResolvedValue({
      manifest,
      modelPath: manifest.modelPath,
      state: "installed",
      message: "Verified"
    });
    const cpu = vi.spyOn(validation, "validateMacCpu").mockResolvedValue();
    const metal = vi.spyOn(validation, "validateMacGguf").mockResolvedValue();
    const coverage = {
      verified: 2,
      historical: 1,
      invalid: 0,
      unsupported: 0,
      incomplete: 0,
      team: 0,
      claims: 0
    };
    let generation = 1;
    let authority = 1;
    const audit = () => ({
      database: "b".repeat(64),
      indexDigest: nativeDigest(String(generation)),
      authorityDigest: nativeDigest(String(authority)),
      hasSignedObservation: false,
      coverage
    });
    const inspect = vi
      .spyOn(migration, "inspectMixedIndex")
      .mockImplementation(async () => audit());
    // A signed observation leaves any uncovered history ineligible for MLX.
    inspect.mockResolvedValueOnce({ ...audit(), hasSignedObservation: true });
    expect(await preview("mlx-metal")).toMatchObject({
      allowed: false,
      coverage: { historical: 1 }
    });
    for (const reason of [
      "unsupported",
      "invalid",
      "incomplete",
      "team",
      "claims"
    ] as const) {
      inspect.mockResolvedValueOnce({
        ...audit(),
        coverage: { ...coverage, [reason]: 1 }
      });
      expect(await preview("mlx-metal")).toMatchObject({
        allowed: false,
        coverage: { [reason]: 1 }
      });
    }
    const management = createAccelerationManagement({
      paths,
      environment: () => environment
    });
    for (const choice of [
      "mlx-metal",
      "gguf-metal",
      "mlx-metal",
      "gguf-cpu",
      "mlx-metal"
    ] as const) {
      const previous = selected().id;
      const audits = inspect.mock.calls.length;
      const snapshot = await management.inspect(true);
      expect(snapshot.switchTargets).toEqual(
        choice === "mlx-metal" ? ["mlx-metal"] : ["gguf-metal", "gguf-cpu"]
      );
      expect(availableSwitchTargets(paths, false)).toEqual(
        choice === "mlx-metal" ? [] : ["gguf-cpu"]
      );
      expect(snapshot.mlxTransition).toBeUndefined();
      expect(inspect.mock.calls.length).toBe(audits);
      const plan = await preview(choice);
      if (!plan.allowed) throw new Error(plan.reason);
      expect(plan.currentPolicy).toBe(snapshot.preference);
      expect(plan.availableFreeBytes).toBeGreaterThanOrEqual(
        plan.requiredFreeBytes
      );
      // Free space can fluctuate between reads without changing the quote.
      const desktop = await management.previewSwitch(choice);
      if (!desktop.allowed) throw new Error(desktop.reason);
      expect(desktop.availableFreeBytes).toBeGreaterThanOrEqual(
        plan.requiredFreeBytes
      );
      expect(desktop.reviewKey).toMatch(/^[a-f0-9]{64}$/);
      expect(desktop).toMatchObject({
        ...plan,
        availableFreeBytes: desktop.availableFreeBytes
      });
      expect(plan.modelCached).toBe(true);
      const apply = () =>
        installReleaseRuntime(paths, {
          environment,
          confirmEmbeddingSwitch: { target: choice, planId: plan.planId }
        });
      generation++;
      coverage.verified++;
      const updated = await management.previewSwitch(choice);
      if (!updated.allowed) throw new Error(updated.reason);
      expect(updated.planId).not.toBe(desktop.planId);
      expect(updated.reviewKey).toBe(desktop.reviewKey);
      // Desktop resumes indexing after review. Losing the last unstamped
      // source changes the audited plan but no GGUF switch terms.
      if (choice !== "mlx-metal") {
        coverage.historical = 0;
        generation++;
        const removed = await management.previewSwitch(choice);
        if (!removed.allowed) throw new Error(removed.reason);
        expect(removed.planId).not.toBe(updated.planId);
        expect(removed.reviewKey).toBe(updated.reviewKey);
        coverage.historical = 1;
        generation--;
      }
      authority++;
      const changed = await management.previewSwitch(choice);
      if (!changed.allowed) throw new Error(changed.reason);
      expect(changed.reviewKey).not.toBe(desktop.reviewKey);
      authority--;
      coverage.verified--;
      await expect(apply()).rejects.toThrow("plan changed");
      expect(selected().id).toBe(previous);
      generation--;
      if (choice === "gguf-metal") {
        expect(plan.downloadBytes).toBe(0);
        const fetcher = vi.mocked(download.fetchBounded);
        const calls = fetcher.mock.calls.length;
        const originalPlan = switching.embeddingSwitchPlan;
        const check = vi.spyOn(switching, "embeddingSwitchPlan");
        for (const cached of [model, payloadRoot(paths, catalog.core)]) {
          check.mockImplementationOnce(async (...args) => {
            const reviewed = await originalPlan(...args);
            renameSync(cached, cached + ".away");
            return reviewed;
          });
          try {
            await expect(apply()).rejects.toThrow(/review/i);
            expect(fetcher).toHaveBeenCalledTimes(calls);
            expect(selected().id).toBe(previous);
          } finally {
            renameSync(cached + ".away", cached);
          }
        }
        check.mockRestore();
        for (const phase of ["verifying", "activating"] as const) {
          try {
            await expect(
              installReleaseRuntime(paths, {
                environment,
                confirmEmbeddingSwitch: { target: choice, planId: plan.planId },
                phase: (current) => {
                  if (current === phase) rmSync(model);
                }
              })
            ).rejects.toThrow(/review/i);
            expect(fetcher).toHaveBeenCalledTimes(calls);
            expect(selected().id).toBe(previous);
          } finally {
            writeFileSync(model, "fixture");
          }
        }
        // Only fresh consent can stage the missing model. A failed probe
        // leaves it cached for the next attempt without changing engines.
        rmSync(model);
        const refreshed = await preview(choice);
        if (!refreshed.allowed) throw new Error(refreshed.reason);
        expect(refreshed.modelCached).toBe(false);
        expect(refreshed.downloadBytes).toBe(transition.ggufModelBytes);
        await expect(apply()).rejects.toThrow(/review/i);
        expect(fetcher).toHaveBeenCalledTimes(calls);
        fetcher.mockImplementationOnce(async (_url, dest) => {
          writeFileSync(dest, "fixture");
        });
        metal.mockRejectedValueOnce(new Error("no Metal"));
        await expect(
          installReleaseRuntime(paths, {
            environment,
            confirmEmbeddingSwitch: { target: choice, planId: refreshed.planId }
          })
        ).rejects.toThrow("GGUF on Metal");
        expect(fetcher).toHaveBeenCalledTimes(calls + 1);
        expect(fetcher.mock.calls.at(-1)?.[2]).toBe(transition.ggufModelBytes);
        expect(selected().id).toBe(previous);
      }
      const result = await management.install(
        {
          mode: "switch-embedding",
          expectedRevision: snapshot.revision,
          confirmEmbeddingSwitch: { target: choice, planId: plan.planId }
        },
        new AbortController().signal,
        () => {}
      );
      expect(result.validation).toBe("inference");
      expect(result.snapshot.model.runtimeKind).toBe(
        choice === "mlx-metal" ? "swift-mlx" : "llama-server"
      );
      expect(result.snapshot.preference).toBe(
        choice === "gguf-cpu" ? "cpu" : "auto"
      );
      expect(selected().localRetrieval).toMatchObject({
        version: 2,
        sourceSelection: previous,
        rule: shared.localEmbeddingRule(
          choice === "mlx-metal" ? "swift-mlx" : "llama-server",
          "local"
        ),
        target: choice === "mlx-metal" ? "swift-mlx" : "llama-server"
      });
      if (choice === "mlx-metal")
        expect(selected().localRetrieval).toHaveProperty(
          "legacyGguf",
          "qwen3-0.6b-v1"
        );
      else expect(selected().localRetrieval).not.toHaveProperty("legacyGguf");
      expect(
        preferences.resolveKoedServerConfig(paths, environment, {
          strict: true
        }).hardwareAcceleration
      ).toBe(choice === "gguf-cpu" ? "cpu" : "auto");
      generation++;
    }
    expect(metal).toHaveBeenCalledTimes(3);
    expect(cpu).toHaveBeenCalledTimes(1);
    // Cached round trips can lose the process on either side of the pointer
    // commit. Reopen the selection from disk, with no in-memory operation.
    for (const target of ["gguf-cpu", "mlx-metal"] as const) {
      const previous = selected().id;
      const before = await management.inspect(true);
      const reviewed = await management.previewSwitch(target);
      if (!reviewed.allowed) throw new Error(reviewed.reason);
      const consent = { target, planId: reviewed.planId };
      const abort = new AbortController();
      await expect(
        installReleaseRuntime(paths, {
          environment,
          confirmEmbeddingSwitch: consent,
          signal: abort.signal,
          phase: (stage) => {
            if (stage === "activating") abort.abort(new Error("cancelled"));
          }
        })
      ).rejects.toThrow("cancelled");
      expect(selected().id).toBe(previous);
      await expect(
        installReleaseRuntime(paths, {
          environment,
          confirmEmbeddingSwitch: consent,
          phase: (stage) => {
            if (stage === "activating") generation++;
          }
        })
      ).rejects.toThrow("plan changed");
      expect(selected().id).toBe(previous);
      generation--;
      const settle = preferences.settleCpuPreference;
      const fault = vi
        .spyOn(preferences, "settleCpuPreference")
        .mockImplementation((home) => {
          if (currentNativeId(home) !== previous) throw new Error("disk full");
          settle(home);
        });
      await expect(
        installReleaseRuntime(paths, {
          environment,
          confirmEmbeddingSwitch: consent
        })
      ).rejects.toThrow("disk full");
      fault.mockRestore();
      expect(selected().id).toBe(previous);
      const pending = JSON.parse(
        readFileSync(paths.serverConfigPath, "utf8")
      ) as Record<string, string>;
      const next =
        pending[
          target === "gguf-cpu" ? "pendingCpuSelection" : "pendingAutoSelection"
        ]!;
      const reopen = () =>
        createAccelerationManagement({ paths, environment: () => environment });
      expect((await reopen().inspect()).preference).toBe(before.preference);
      activateNativeSelection(paths, next);
      expect((await reopen().inspect()).preference).toBe(
        target === "gguf-cpu" ? "cpu" : "auto"
      );
      expect(selected().localRetrieval).toMatchObject({
        version: 2,
        sourceSelection: previous
      });
      // A new review after recovery must work on the first attempt, including
      // when the previous marker has not yet been folded into the config.
      activateNativeSelection(paths, previous);
      const restarted = reopen();
      const snapshot = await restarted.inspect(true);
      const retry = await restarted.previewSwitch(target);
      if (!retry.allowed) throw new Error(retry.reason);
      await restarted.install(
        {
          mode: "switch-embedding",
          expectedRevision: snapshot.revision,
          confirmEmbeddingSwitch: { target, planId: retry.planId }
        },
        new AbortController().signal,
        () => {}
      );
      expect(selected().id).toBe(next);
      expect(readFileSync(paths.serverConfigPath, "utf8")).not.toMatch(
        /pending(Auto|Cpu)Selection/
      );
      generation++;
    }
    // A withdrawn destination invalidates pending consent, not startup.
    const installed = selected();
    const targetBackend = "gguf-metal";
    const prior = await preview(targetBackend);
    if (!prior.allowed) throw new Error(prior.reason);
    const confirm = (planId: string) =>
      installReleaseRuntime(paths, {
        environment,
        confirmEmbeddingSwitch: { target: targetBackend, planId }
      });
    catalogSpy.mockReturnValue(buildCatalog(["mlx-metal"]));
    await expect(confirm(prior.planId)).rejects.toThrow("verified this switch");
    expect(resolveSelectedCoreForStart(paths, environment)).toBe(
      installed.root
    );

    vi.spyOn(shared, "releaseEmbeddingPolicy", "get").mockImplementation(
      () => reviewed
    );
    const approved = shared.localPairApproved;
    vi.spyOn(shared, "localPairApproved").mockImplementation((engine, use) =>
      approved(engine, use, reviewed)
    );
    const database = shared.localReceiptDatabase;
    vi.spyOn(shared, "localReceiptDatabase").mockImplementation(
      (receipt, use) => database(receipt, use, reviewed)
    );
    reviewed = shared.compileEmbeddingPolicy([
      ...grants,
      {
        consumer: shared.localMlxEpoch,
        document: shared.embeddingContractId("gguf-cuda"),
        use: "recall"
      }
    ]);
    catalogSpy.mockReturnValue(buildCatalog());
    expect(resolveSelectedCoreForStart(paths, environment)).toBe(
      installed.root
    );
    await expect(confirm(prior.planId)).rejects.toThrow("plan changed");

    // Withdrawing either required use blocks startup and repair. The other
    // direction can still qualify independently for a new, audited switch.
    for (const use of ["recall", "work"] as const) {
      reviewed = shared.compileEmbeddingPolicy(
        grants.filter(
          (entry) =>
            entry.consumer !== shared.localMlxEpoch || entry.use !== use
        )
      );
      catalogSpy.mockReturnValue(buildCatalog([targetBackend]));
      expect(() => resolveSelectedCoreForStart(paths, environment)).toThrow(
        "--check-embedding-switch gguf-metal"
      );
      await expect(
        installReleaseRuntime(paths, { environment })
      ).rejects.toThrow("mixed Recall");
      await expect(confirm(prior.planId)).rejects.toThrow("plan changed");
      expect(currentNativeId(paths)).toBe(installed.id);
      expect(await preview(targetBackend)).toMatchObject({
        allowed: true,
        coverage: { historical: 1 }
      });
    }
    inspect.mockResolvedValueOnce({
      ...audit(),
      database: "d".repeat(64)
    });
    const foreign = await preview(targetBackend);
    if (foreign.allowed) throw new Error("Accepted another database");
    expect(foreign.reason).toContain("different database");
    inspect.mockResolvedValueOnce({
      ...audit(),
      coverage: { ...coverage, unsupported: 1 }
    });
    expect(await preview(targetBackend)).toMatchObject({
      allowed: false,
      coverage: { unsupported: 1 }
    });
    const recovery = await preview(targetBackend);
    if (!recovery.allowed) throw new Error(recovery.reason);
    await confirm(recovery.planId);
    expect(selected().pin.recipeId).toBe(gguf.recipeId);
    expect(selected().localRetrieval).not.toHaveProperty("legacyGguf");
    expect(resolveSelectedCoreForStart(paths, environment)).toBe(
      selected().root
    );
    expect((await preview("mlx-metal")).allowed).toBe(false);
  }, 30000);
  it("keeps the GGUF selection through stale consent, failed Metal validation and cancellation, then commits both changes", async () => {
    const { catalog, paths, host, source, target, swift } = pairedMac();
    vi.mocked(os.release).mockReturnValue(host.darwin);
    vi.spyOn(os, "cpus").mockReturnValue([{ model: host.cpu } as os.CpuInfo]);
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    vi.spyOn(download, "fetchBounded").mockImplementation(async (url, dest) => {
      copyFileSync(url === swift.url ? target.archive : source.archive, dest);
    });
    const commandSpy = vi
      .spyOn(command, "nativeCommand")
      .mockResolvedValue("Metal0: synthetic");
    const environment = {
      KOED_HOME: paths.koedHome,
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const initial = await installReleaseRuntime(paths, {
      environment: { ...environment, KOED_EMBEDDING_ACCELERATION: "cpu" }
    });
    const selected = () => readNativeSelection(paths, catalog)!;
    expect(selected().pin.recipeId).toBe(catalog.core.recipeId);
    const options = { environment, confirmMlxSwitch: "a".repeat(64) };
    // Fresh-install qualification alone never authorizes a migration.
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      "hasn’t verified"
    );
    const localRetrieval = {
      version: 1 as const,
      rule: localMlxRule,
      sourceSelection: initial.selectionId!,
      database: "b".repeat(64),
      indexDigest: "c".repeat(64)
    };
    const plan = {
      target: swift,
      planId: options.confirmMlxSwitch,
      localRetrieval,
      modelBytes: 0,
      downloadBytes: swift.archiveBytes,
      requiredFreeBytes: swift.expandedBytes
    };
    const review = vi.spyOn(migration, "migrationPlan").mockResolvedValue(plan);
    const manifest = bundle.mlxManifest(paths.modelsDir);
    mkdirSync(manifest.modelPath, { recursive: true });
    const status = {
      manifest,
      modelPath: manifest.modelPath,
      state: "installed" as const,
      message: "Verified"
    };
    vi.spyOn(bundle, "installMlxBundle").mockResolvedValue({
      ...status,
      ok: true
    });
    vi.spyOn(bundle, "mlxBundleStatus").mockResolvedValue(status);
    await expect(
      installReleaseRuntime(paths, {
        ...options,
        confirmMlxSwitch: "f".repeat(64)
      })
    ).rejects.toThrow("plan changed");
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      "Koed couldn’t run MLX on this Mac. You’re still using GGUF."
    );
    expect(selected().id).toBe(initial.selectionId);
    commandSpy.mockImplementation(async (_path, args) =>
      args.includes("--validate")
        ? "Swift MLX Metal inference verified"
        : "Metal0: synthetic"
    );
    const abort = new AbortController();
    await expect(
      installReleaseRuntime(paths, {
        ...options,
        signal: abort.signal,
        phase: (phase) => {
          if (phase === "activating") abort.abort();
        }
      })
    ).rejects.toThrow();
    expect(selected().id).toBe(initial.selectionId);
    await expect(
      installReleaseRuntime(paths, {
        ...options,
        phase: (phase) => {
          if (phase === "activating")
            review.mockResolvedValueOnce({ ...plan, planId: "d".repeat(64) });
        }
      })
    ).rejects.toThrow("plan changed");
    expect(selected().id).toBe(initial.selectionId);
    expect(selected().localRetrieval).toBeUndefined();
    const switched = await installReleaseRuntime(paths, options);
    expect(selected().pin.recipeId).toBe(swift.recipeId);
    expect(selected().localRetrieval).toEqual(localRetrieval);
    expect(
      (await installReleaseRuntime(paths, { environment })).selectionId
    ).toBe(switched.selectionId);
    await expect(
      installReleaseRuntime(paths, {
        environment,
        confirmCpuSwitch: switched.selectionId
      })
    ).rejects.toThrow("reviewed GGUF switch");
  });
  it("distinguishes generated source defaults from explicit GGUF choices in Desktop and the CLI", async () => {
    const { catalog, paths, host } = pairedMac();
    vi.spyOn(metal, "metalDeviceAvailable").mockReturnValue(true);
    vi.spyOn(os, "cpus").mockReturnValue([{ model: host.cpu } as os.CpuInfo]);
    vi.mocked(os.release).mockReturnValue(host.darwin);
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    const environment: NodeJS.ProcessEnv = {
      KOED_HOME: paths.koedHome,
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const management = createAccelerationManagement({
      paths,
      environment: () => environment
    });
    const file = resolve(temp, ".env");
    const generated = [
      "# BEGIN GENERATED APP ENV EXAMPLES",
      "EMBEDDING_MODEL_KEY=qwen3-0.6b",
      "OTHER_SETTING=retained",
      "EMBEDDING_LLAMA_SERVER_BINARY=/opt/llama.cpp/llama-server",
      "# END GENERATED APP ENV EXAMPLES",
      ""
    ].join("\r\n");
    const check = async (mlx: boolean) => {
      const cli = environmentWithRepoEnv(temp, environment);
      expect(cli.OTHER_SETTING).toBe("retained");
      expect(collectReleaseRuntimeStatus(paths, cli)).toMatchObject({
        embeddingRuntime: mlx ? "swift-mlx" : "llama-server"
      });
      expect(Boolean((await management.inspect(true)).freshMacSetup)).toBe(mlx);
    };
    writeFileSync(file, generated);
    await check(true);
    expect(
      environmentWithRepoEnv(temp, { KOED_DEPENDENCY_MODE: "external" })
    ).toMatchObject({
      EMBEDDING_MODEL_KEY: "qwen3-0.6b",
      EMBEDDING_LLAMA_SERVER_BINARY: "/opt/llama.cpp/llama-server"
    });
    environment.EMBEDDING_MODEL_KEY = "qwen3-0.6b";
    await check(false);
    delete environment.EMBEDDING_MODEL_KEY;
    environment.KOED_ENV_PATH = file;
    await check(false);
    delete environment.KOED_ENV_PATH;
    for (const contents of [
      generated + "EMBEDDING_MODEL_KEY=qwen3-0.6b\n",
      generated.replace("/opt/llama.cpp/", "/custom/"),
      generated.replace("# BEGIN GENERATED APP ENV EXAMPLES", "")
    ]) {
      writeFileSync(file, contents);
      await check(false);
    }
  });
  it("exposes the same fresh Mac choices in Desktop inspection and release setup", async () => {
    const { catalog, paths, host, gguf, swift } = pairedMac();
    const probe = vi.spyOn(metal, "metalDeviceAvailable").mockReturnValue(true);
    vi.spyOn(os, "cpus").mockReturnValue([{ model: host.cpu } as os.CpuInfo]);
    vi.mocked(os.release).mockReturnValue(host.darwin);
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    const freshMacSetup = {
      mlxDownloadBytes: swift.archiveBytes + 644_576_603,
      cpuDownloadBytes: gguf.archiveBytes + 639_150_592
    };
    expect(collectReleaseRuntimeStatus(paths, {})).toMatchObject({
      embeddingRuntime: "swift-mlx",
      downloadBytes: freshMacSetup.mlxDownloadBytes,
      freshMacSetup
    });
    expect(
      collectReleaseRuntimeStatus(paths, { KOED_EMBEDDING_ACCELERATION: "cpu" })
    ).toMatchObject({
      embeddingRuntime: "llama-server",
      freshMacSetup
    });
    const environment: NodeJS.ProcessEnv = {
      KOED_HOME: paths.koedHome,
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const management = createAccelerationManagement({
      paths,
      environment: () => environment
    });
    probe.mockReturnValue(false);
    const unsupported = await management.inspect(true);
    expect(unsupported.freshMacSetup).toBeUndefined();
    expect(unsupported.hardware.state).toBe("unavailable");
    expect(management.runtimeStatus().embeddingRuntime).toBe("llama-server");
    probe.mockReturnValue(true);
    const initial = await management.inspect();
    expect(initial.revision).not.toBe(unsupported.revision);
    expect(initial.freshMacSetup).toEqual(freshMacSetup);
    expect(management.runtimeStatus()).toMatchObject({
      pairedMac: true,
      embeddingRuntime: "swift-mlx"
    });
    const saved = await management.save({
      preference: "cpu",
      expectedRevision: initial.revision
    });
    expect(saved.freshMacSetup).toEqual(freshMacSetup);
    expect(management.runtimeStatus()).toMatchObject({
      pairedMac: true,
      embeddingRuntime: "llama-server"
    });
    await management.save({
      preference: "auto",
      expectedRevision: saved.revision
    });
    environment.KOED_ENV_PATH = resolve(temp, "operator.env");
    writeFileSync(
      environment.KOED_ENV_PATH,
      "KOED_EMBEDDING_MODEL_PATH=custom.gguf\n"
    );
    expect((await management.inspect(true)).freshMacSetup).toBeUndefined();
    expect(management.runtimeStatus()).toMatchObject({
      embeddingRuntime: "llama-server"
    });
    expect(management.runtimeStatus()).not.toHaveProperty("pairedMac");
    delete environment.KOED_ENV_PATH;
    const beforeDatabase = await management.inspect(true);
    mkdirSync(paths.postgresDataDir, { recursive: true });
    writeFileSync(resolve(paths.postgresDataDir, "PG_VERSION"), "17");
    const existing = await management.inspect(true);
    expect(existing.freshMacSetup).toBeUndefined();
    expect(existing.revision).not.toBe(beforeDatabase.revision);
    expect(collectReleaseRuntimeStatus(paths, {})).not.toHaveProperty(
      "freshMacSetup"
    );
  });
  it("uses Metal capability across chip and OS releases and preserves existing selections", () => {
    const probe = vi.spyOn(metal, "metalDeviceAvailable").mockReturnValue(true);
    const { catalog, paths, host, gguf, swift, bundle } = pairedMac();
    const plan = (policy = "auto", env: NodeJS.ProcessEnv = {}) =>
      plannedNativeCore(catalog, undefined, paths, env, policy, host);
    expect(plan()).toEqual(swift);
    expect(plan("cpu")).toEqual(gguf);
    for (const env of [
      { KOED_DEPENDENCY_MODE: "external" },
      { KOED_EMBEDDING_MODEL_PATH: "custom.gguf" },
      { LLAMA_SERVER_BINARY: "custom" },
      { KOED_EMBEDDING_DEVICE: "Metal0" }
    ])
      expect(plan("auto", env)).toEqual(gguf);
    const future = { cpu: "Apple M8 Ultra", darwin: "28.2.1" };
    for (const where of [
      future,
      { ...host, darwin: "25.0.0" },
      { ...host, darwin: "25.6.1" }
    ])
      expect(
        plannedNativeCore(catalog, undefined, paths, {}, "auto", where)
      ).toEqual(swift);
    probe.mockReturnValue(false);
    expect(plan()).toEqual(gguf);
    expect(plan("metal")).toEqual(gguf);
    probe.mockClear().mockReturnValue(true);
    for (const darwin of ["24.9.0", "25", "bogus"])
      expect(
        plannedNativeCore(catalog, undefined, paths, {}, "auto", {
          ...host,
          darwin
        })
      ).toEqual(gguf);
    expect(plannedNativeCore(catalog, gguf, paths, {}, "auto", host)).toEqual(
      gguf
    );
    for (const off of [bundle(), bundle({ enabled: false, exclusions: [] })]) {
      expect(
        plannedNativeCore(off, undefined, paths, {}, "auto", host)
      ).toEqual(gguf);
      expect(plannedNativeCore(off, swift, paths, {}, "auto", host)).toEqual(
        swift
      );
    }
    expect(probe).not.toHaveBeenCalled();
    for (const rule of [host, { cpu: host.cpu }, { darwin: host.darwin }]) {
      const blocked = bundle({ enabled: true, exclusions: [rule] });
      expect(
        plannedNativeCore(blocked, undefined, paths, {}, "auto", host)
      ).toEqual(gguf);
      expect(
        plannedNativeCore(blocked, undefined, paths, {}, "auto", future)
      ).toEqual(swift);
      expect(
        plannedNativeCore(blocked, swift, paths, {}, "auto", host)
      ).toEqual(swift);
    }
    const exact = bundle({ enabled: true, exclusions: [host] });
    expect(
      plannedNativeCore(exact, undefined, paths, {}, "auto", {
        ...host,
        darwin: "25.6.1"
      })
    ).toEqual(swift);
    expect(
      plannedNativeCore(exact, undefined, paths, {}, "auto", {
        ...host,
        cpu: "Apple M3"
      })
    ).toEqual(swift);
    for (const invalid of [{}, { cpu: "*" }, { darwin: "25.*" }])
      expect(() => bundle({ enabled: true, exclusions: [invalid] })).toThrow();
    Object.defineProperty(process, "arch", {
      value: "x64",
      configurable: true
    });
    expect(plan()).toEqual(gguf);
    Object.defineProperty(process, "arch", {
      value: "arm64",
      configurable: true
    });
    mkdirSync(paths.postgresDataDir, { recursive: true });
    writeFileSync(resolve(paths.postgresDataDir, "PG_VERSION"), "17");
    expect(plan()).toEqual(gguf);
  });
  function automaticMac() {
    const { catalog, host, paths, swift, target, source, gguf } = pairedMac();
    vi.mocked(os.release).mockReturnValue(host.darwin);
    vi.spyOn(metal, "metalDeviceAvailable").mockReturnValue(true);
    const release = vi
      .spyOn(catalogModule, "getNativeRuntimeCatalog")
      .mockReturnValue(catalog);
    const downloadCore = vi
      .spyOn(download, "fetchBounded")
      .mockImplementation(async (url, dest) => {
        copyFileSync(url === swift.url ? target.archive : source.archive, dest);
      });
    const environment: NodeJS.ProcessEnv = {
      KOED_HOME: paths.koedHome,
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const run = () => installReleaseRuntime(paths, { environment });
    return {
      paths,
      gguf,
      catalog,
      release,
      downloadCore,
      environment,
      run,
      ...cachedMlx(paths)
    };
  }

  it("checks the effective PostgreSQL cluster during planning, version admission and final activation", async () => {
    const { paths, environment, run, gguf, probe, downloadCore } =
      automaticMac();
    const data = resolve(temp, "separate-cluster");
    environment.KOED_POSTGRES_DATA_DIR = " " + data + " ";
    mkdirSync(data);
    const version = resolve(data, "PG_VERSION");
    writeFileSync(version, "16");
    expect(collectReleaseRuntimeStatus(paths, environment)).toMatchObject({
      embeddingRuntime: "llama-server"
    });
    await expect(run()).rejects.toThrow("another major version");
    expect(downloadCore).not.toHaveBeenCalled();
    rmSync(version);
    expect(collectReleaseRuntimeStatus(paths, environment)).toMatchObject({
      embeddingRuntime: "swift-mlx"
    });
    probe.mockImplementation(async (_, args) => {
      if (args[0] !== "--validate") return "Metal0: synthetic";
      writeFileSync(version, "17");
      return "Swift MLX Metal inference verified";
    });
    await expect(run()).rejects.toThrow("eligibility changed");
    expect(currentNativeId(paths)).toBeNull();
    expect(collectReleaseRuntimeStatus(paths, environment)).toMatchObject({
      embeddingRuntime: "llama-server"
    });
    expect(await run()).toMatchObject({ coreId: gguf.recipeId });
  });

  it.each([
    "MODEL_ARTIFACT_SHA256",
    "EMBEDDING_MODEL_ARTIFACT_SHA256",
    "KOED_EMBEDDING_MODEL_SHA256"
  ])("honours %s before selecting a runtime", async (name) => {
    const { paths, environment, run, gguf, check } = automaticMac();
    const digest =
      shared.resolveSupportedEmbeddingModelConfig(
        "qwen3-0.6b"
      ).defaultArtifactSha256;
    environment[name] = digest.toUpperCase();
    expect(
      resolveLocalModelManifest(paths, "embedding", environment).sha256
    ).toBe(digest);
    expect(collectReleaseRuntimeStatus(paths, environment)).toMatchObject({
      embeddingRuntime: "llama-server"
    });
    expect(await run()).toMatchObject({ coreId: gguf.recipeId });
    expect(check).not.toHaveBeenCalled();
  });

  it("keeps the working MLX core until the new binary passes checkpoint verification and inference", async () => {
    const {
      paths,
      run,
      probe,
      release,
      downloadCore,
      check,
      manifest,
      catalog
    } = automaticMac();
    const previous = await run();
    probe.mockClear();
    check.mockClear();
    expect(await run()).toMatchObject({
      selectionId: previous.selectionId,
      changed: false
    });
    expect(check).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    if (!("mlx" in catalog) || !catalog.mlx)
      throw new Error("Missing MLX catalog");
    const update = fixture("1.2.0", { mlx: true });
    release.mockReturnValue(
      catalogModule.selectNativeRuntimeCatalog(
        {
          schemaVersion: 2,
          linux: null,
          macos: {
            ...catalog,
            mlx: { ...catalog.mlx, core: update.catalog.core }
          }
        },
        "darwin",
        "arm64"
      )
    );
    downloadCore.mockImplementation(async (_, dest) => {
      copyFileSync(update.archive, dest);
    });
    check.mockResolvedValueOnce({
      manifest,
      modelPath: manifest.modelPath,
      state: "checksum_mismatch",
      message: "Damaged"
    });
    await expect(run()).rejects.toThrow("checkpoint failed verification");
    expect(currentNativeId(paths)).toBe(previous.selectionId);
    probe.mockResolvedValue("Metal0: device only");
    await expect(run()).rejects.toThrow("previous version is still selected");
    expect(probe.mock.calls.some(([, args]) => args[0] === "--validate")).toBe(
      true
    );
    expect(currentNativeId(paths)).toBe(previous.selectionId);
    probe.mockImplementation(async (_, args) =>
      args[0] === "--validate"
        ? "Swift MLX Metal inference verified"
        : "Metal0: device"
    );
    const next = await run();
    expect(next).toMatchObject({
      coreId: update.catalog.core.recipeId,
      validation: { scope: "inference" }
    });
    expect(next.selectionId).not.toBe(previous.selectionId);
    expect(currentNativeId(paths)).toBe(next.selectionId);
  });

  it("commits fresh MLX only after pinned model and Metal inference checks, and rechecks eligibility", async () => {
    const { catalog, host, paths, swift, target } = pairedMac();
    vi.mocked(os.release).mockReturnValue(host.darwin);
    const available = vi
      .spyOn(metal, "metalDeviceAvailable")
      .mockReturnValue(true);
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    const downloadCore = vi
      .spyOn(download, "fetchBounded")
      .mockImplementation(async (url, dest) => {
        expect(url).toBe(swift.url);
        copyFileSync(target.archive, dest);
      });
    const { check, install, manifest, probe } = cachedMlx(paths);
    const environment = {
      KOED_HOME: paths.koedHome,
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const phases: string[] = [];
    const run = () =>
      installReleaseRuntime(paths, {
        environment,
        phase: (p) => phases.push(p)
      });
    check
      .mockResolvedValueOnce({
        manifest,
        modelPath: manifest.modelPath,
        state: "missing",
        message: "Missing"
      })
      .mockResolvedValueOnce({
        manifest,
        modelPath: manifest.modelPath,
        state: "checksum_mismatch",
        message: "Changed"
      });
    await expect(run()).rejects.toThrow("checkpoint failed verification");
    expect(install).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls.some(([, args]) => args[0] === "--validate")).toBe(
      false
    );
    expect(currentNativeId(paths)).toBeNull();
    probe.mockResolvedValue("Metal0: device alone");
    await expect(run()).rejects.toThrow("couldn’t verify MLX");
    expect(currentNativeId(paths)).toBeNull();
    probe.mockImplementation(async (_, args) => {
      if (args[0] !== "--validate") return "Metal0: device";
      available.mockReturnValue(false);
      return "Swift MLX Metal inference verified";
    });
    await expect(run()).rejects.toThrow("eligibility changed");
    expect(currentNativeId(paths)).toBeNull();
    available.mockReturnValue(true);
    probe.mockImplementation(async (_, args) =>
      args[0] === "--validate"
        ? "Swift MLX Metal inference verified"
        : "Metal0: device"
    );
    phases.length = 0;
    const result = await run();
    expect(result).toMatchObject({
      ok: true,
      validation: { scope: "inference" },
      downloadedBytes: 0,
      coreId: swift.recipeId
    });
    expect(phases).toEqual([
      "checking",
      "verifying",
      "inference",
      "activating"
    ]);
    expect(currentNativeId(paths)).toBe(result.selectionId);
    expect(downloadCore).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledTimes(1);
  });
  it("keeps MLX through failed CPU staging and blocks existing databases", async () => {
    vi.mocked(os.release).mockReturnValue("25.6.0");
    const mlx = fixture("1.0.0", { mlx: true });
    const gguf = fixture("1.1.0");
    const catalog = vi
      .spyOn(catalogModule, "getNativeRuntimeCatalog")
      .mockReturnValue(mlx.catalog);
    vi.spyOn(command, "nativeCommand").mockResolvedValue("Metal0: synthetic");
    const fetcher = vi
      .spyOn(download, "fetchBounded")
      .mockImplementation(async (url, dest) => {
        copyFileSync(
          url === mlx.catalog.core.url ? mlx.archive : gguf.archive,
          dest
        );
        return undefined;
      });
    const environment = {
      KOED_HOME: resolve(temp, "home"),
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const paths = resolveKoedServerPaths(environment);
    cachedMlx(paths);
    const initial = await installReleaseRuntime(paths, { environment });
    const options = { environment, confirmCpuSwitch: initial.selectionId };
    catalog.mockReturnValue(gguf.catalog);
    expect(collectReleaseRuntimeStatus(paths, environment)).toMatchObject({
      cpuTransition: { allowed: true }
    });
    await expect(
      installReleaseRuntime(paths, {
        ...options,
        confirmCpuSwitch: "f".repeat(64)
      })
    ).rejects.toThrow("selection changed");
    mkdirSync(paths.postgresDataDir, { recursive: true });
    writeFileSync(resolve(paths.postgresDataDir, "PG_VERSION"), "17");
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      "existing database"
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    rmSync(resolve(paths.postgresDataDir, "PG_VERSION"));
    // The empty-home CPU switch can need an archive but no model download.
    const cached = resolve(paths.modelsDir, "Qwen3-Embedding-0.6B-Q8_0.gguf");
    mkdirSync(paths.modelsDir, { recursive: true });
    writeFileSync(cached, "fixture");
    fetcher.mockImplementationOnce(async (_url, dest) => {
      copyFileSync(gguf.archive, dest);
      rmSync(cached);
    });
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      /review/i
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(currentNativeId(paths)).toBe(initial.selectionId);
    const model = vi
      .spyOn(transition, "ensureCpuModel")
      .mockResolvedValue(undefined);
    vi.spyOn(transition, "verifyCpuModel").mockReturnValue("model.gguf");
    for (const failure of ["download cancelled", "download failed"]) {
      model.mockRejectedValueOnce(new Error(failure));
      await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
        failure
      );
      expect(currentNativeId(paths)).toBe(initial.selectionId);
    }
    const probe = vi
      .spyOn(validation, "validateMacCpu")
      .mockRejectedValueOnce(new Error("probe failed"))
      .mockResolvedValue(undefined);
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      "probe failed"
    );
    expect(currentNativeId(paths)).toBe(initial.selectionId);
    mkdirSync(paths.configDir, { recursive: true });
    const original = { hardwareAcceleration: "auto", futureField: 42 };
    writeFileSync(paths.serverConfigPath, JSON.stringify(original));
    const settle = vi.spyOn(preferences, "settleCpuPreference");
    settle
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error("disk full");
      });
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      "disk full"
    );
    settle.mockRestore();
    expect(currentNativeId(paths)).toBe(initial.selectionId);
    const current = () => collectReleaseRuntimeStatus(paths, environment);
    expect(current()).toMatchObject({
      embeddingRuntime: "swift-mlx",
      executionPolicy: "auto"
    });
    const receipt = JSON.parse(
      readFileSync(paths.serverConfigPath, "utf8")
    ) as { pendingCpuSelection: string };
    // Recreate both process-loss boundaries with the admitted on-disk
    // receipts. No in-memory installer state is needed to resolve the policy.
    activateNativeSelection(paths, receipt.pendingCpuSelection);
    expect(current()).toMatchObject({
      embeddingRuntime: "llama-server",
      executionPolicy: "cpu"
    });
    expect(await installReleaseRuntime(paths, { environment })).toMatchObject({
      changed: false
    });
    expect(JSON.parse(readFileSync(paths.serverConfigPath, "utf8"))).toEqual({
      ...original,
      hardwareAcceleration: "cpu"
    });
    writeFileSync(paths.serverConfigPath, JSON.stringify(original));
    expect(current()).toMatchObject({
      embeddingRuntime: "llama-server",
      executionPolicy: "auto"
    });
    activateNativeSelection(paths, initial.selectionId!);
    expect(await installReleaseRuntime(paths, options)).toMatchObject({
      changed: true,
      executionPolicy: "cpu"
    });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(collectReleaseRuntimeStatus(paths, environment)).toMatchObject({
      embeddingRuntime: "llama-server",
      executionPolicy: "cpu"
    });
  });
  it("binds the verified Swift core to the MLX bundle and service, preserving the selected engine", async () => {
    const { archive, catalog } = fixture("1.0.0", { mlx: true });
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    const downloadCore = vi
      .spyOn(download, "fetchBounded")
      .mockImplementation(async (_url, destination) => {
        copyFileSync(archive, destination);
      });
    const environment = {
      KOED_HOME: resolve(temp, "home"),
      KOED_DEPENDENCY_MODE: "bundled-local"
    };
    const paths = resolveKoedServerPaths(environment);
    await expect(installReleaseRuntime(paths, { environment })).rejects.toThrow(
      "macOS 26"
    );
    vi.mocked(os.release).mockReturnValue("25.0.0");
    await expect(
      installReleaseRuntime(paths, {
        environment: { ...environment, KOED_EMBEDDING_ACCELERATION: "cpu" }
      })
    ).rejects.toThrow("requires Metal");
    expect(downloadCore).not.toHaveBeenCalled();
    const { probe: probes, check, manifest, install } = cachedMlx(paths);
    expect(await installReleaseRuntime(paths, { environment })).toMatchObject({
      ok: true,
      changed: true
    });
    check.mockRestore();
    install.mockRestore();
    rmSync(manifest.modelPath, { recursive: true });
    expect(probes.mock.calls.map(([path]) => path)).toContainEqual(
      expect.stringContaining("mlx/koed-mlx-server")
    );
    expect(probes.mock.calls.map(([path]) => path)).not.toContainEqual(
      expect.stringContaining("llama")
    );
    paths.nativeSelectionRoot = resolveSelectedCoreForStart(paths, environment);
    const effective = resolveEffectiveRuntimeConfig(
      paths,
      environment,
      "source"
    );
    expect(calculateRuntimeRequirements(effective).native).toEqual([
      "postgres",
      "swift-mlx"
    ]);
    const model = resolveLocalModelManifest(paths, "embedding", environment);
    expect(model.key).toBe(mlxModelKey);
    expect(
      resolveLocalModelManifest(paths, "embedding", {
        KOED_DEPENDENCY_MODE: "external"
      }).filename
    ).toMatch(/gguf$/);
    const runtime = resolveLocalEmbeddingRuntimePaths(paths, environment);
    expect(runtime.engine.kind).toBe("swift-mlx");
    expect(localEmbeddingEnv(runtime)).toMatchObject({
      MODEL_KEY: model.key,
      KOED_INTERNAL_EMBEDDING_RUNTIME: "swift-mlx"
    });
    expect(localEmbeddingEnv(runtime)).not.toHaveProperty(
      "LLAMA_SERVER_BINARY"
    );
    const inspect = (override: Record<string, unknown>) =>
      collectLocalEmbeddingRuntimeStatus(paths, environment, {
        existsSync: () => true,
        fetch: async () =>
          Response.json({
            status: "ok",
            runtimeKind: "swift-mlx",
            modelKey: model.key,
            dimensions: 1024,
            artifactHash: model.sha256,
            acceleration: "metal;runtime=swift-mlx",
            ...override
          })
      });
    const missing = await inspect({});
    expect(missing.action).toContain("models install");
    expect(missing).toMatchObject({
      state: "needs_attention",
      details: { runtimeKind: "swift-mlx", requestedPolicy: "auto" }
    });
    vi.spyOn(bundle, "mlxLayoutIssue").mockResolvedValue(null);
    expect(await inspect({})).toMatchObject({
      state: "healthy",
      details: { runtimeKind: "swift-mlx", backend: "metal" }
    });
    expect((await inspect({ artifactHash: undefined })).state).toBe(
      "not_configured"
    );
    expect((await inspect({ runtimeKind: "llama-server" })).state).toBe(
      "not_configured"
    );
    expect(downloadCore).toHaveBeenCalledTimes(1);
    downloadCore.mockRestore();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response("short")
    );
    await expect(
      installLocalModel(paths, "embedding", environment, { fetch })
    ).rejects.toThrow("Incomplete MLX download");
    expect(String(fetch.mock.calls[0]?.[0])).toMatch(
      /407ad2329cd30702720aafe83f74a1ba30fdfbca\/config.json$/
    );
    expect(readdirSync(paths.modelsDir)).toEqual([]);
    expect(() =>
      resolveSelectedCoreForStart(paths, {
        ...environment,
        KOED_EMBEDDING_ACCELERATION: "cpu"
      })
    ).toThrow("compatible index");
    expect(await installReleaseRuntime(paths, { environment })).toMatchObject({
      ok: true,
      changed: false
    });
    writeFileSync(
      resolve(paths.nativeSelectionRoot!, "mlx/mlx.metallib"),
      "MTLBtamper"
    );
    expect(() => resolveSelectedCoreForStart(paths, environment)).toThrow(
      "Metal library"
    );
  });
  it("rejects invalid directories during staging and admits the resulting valid staged archive", async () => {
    const { root } = fixture("1.0.0");
    rmSync(resolve(root, "native-core-manifest.json"));
    for (const path of [
      "llama.cpp/metal/LICENSE",
      "third-party-licenses/openssl/LICENSE.txt",
      "third-party-licenses/postgres/COPYRIGHT",
      "third-party-licenses/pgvector/LICENSE"
    ]) {
      const file = resolve(root, path);
      mkdirSync(resolve(file, ".."), { recursive: true });
      writeFileSync(file, "license", { mode: 0o644 });
    }
    const repo = resolve(import.meta.dirname, "../../..");
    const manifestLib = resolve(
      repo,
      "scripts/native-runtime/manifest-lib.mjs"
    );
    execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      "import {pathToFileURL} from 'node:url'; const m = await import(pathToFileURL(process.argv[1])); m.writeRuntimeAssetManifest({runtimeRoot:process.argv[2],platform:'macos',architecture:'arm64'});",
      manifestLib,
      root
    ]);
    const sources = JSON.parse(
      readFileSync(
        resolve(repo, "scripts/native-runtime/sources.macos-arm64.json"),
        "utf8"
      )
    ) as unknown;
    writeFileSync(
      resolve(root, "provenance.json"),
      JSON.stringify({
        schemaVersion: 1,
        artifact: {
          platform: "macos",
          architecture: "arm64",
          version: "1.2.3"
        },
        source: { kind: "pinned-sources", manifest: sources }
      })
    );
    const script = resolve(repo, "scripts/native-runtime/stage-macos-core.mjs");
    const inspect = () =>
      spawnSync(
        process.execPath,
        [script, "--source-dir", root, "--inspect-inventory"],
        { cwd: repo, encoding: "utf8" }
      );
    for (const name of ["postgres/share/unrelated", "llama.cpp/metal/nested"]) {
      const path = resolve(root, name);
      mkdirSync(path, { recursive: true });
      const rejected = inspect();
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toMatch(/unexpected.*directory/i);
      rmSync(path, { recursive: true });
      if (name.startsWith("postgres/share/"))
        rmSync(resolve(root, "postgres/share"), { recursive: true });
    }
    const inspected = inspect();
    expect(inspected.status).toBe(0);
    const out = resolve(temp, "staged");
    const staged = spawnSync(
      process.execPath,
      [
        script,
        "--source-dir",
        root,
        "--out-dir",
        out,
        "--version",
        "1.2.3",
        "--frozen-inventory-sha256",
        inspected.stdout.trim()
      ],
      { cwd: repo, encoding: "utf8" }
    );
    expect(staged.status, staged.stderr).toBe(0);
    const report = JSON.parse(staged.stdout) as {
      recipeId: string;
      runtimeVersion: string;
      target: unknown;
      contracts: unknown;
      components: unknown;
      archive: string;
      sha256: string;
      archiveBytes: number;
      manifestSha256: string;
      expandedBytes: number;
    };
    const core = {
      recipeId: report.recipeId,
      runtimeVersion: report.runtimeVersion,
      target: report.target,
      contracts: report.contracts,
      components: report.components,
      url: `https://github.com/koed-labs/koed/releases/download/native-core-${report.recipeId}/${report.archive}`,
      sha256: report.sha256,
      archiveBytes: report.archiveBytes,
      manifestSha256: report.manifestSha256,
      expandedBytes: report.expandedBytes
    };
    const catalog = catalogModule.selectNativeRuntimeCatalog(
      {
        schemaVersion: 2,
        linux: null,
        macos: {
          schemaVersion: 1,
          minimumCoreVersion: "1.0.0",
          core,
          cuda: null
        }
      },
      "darwin",
      "arm64"
    );
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    vi.spyOn(download, "fetchBounded").mockImplementation(
      async (_url, destination) => {
        copyFileSync(resolve(out, report.archive), destination);
      }
    );
    vi.spyOn(command, "nativeCommand").mockResolvedValue("MTL0: synthetic GPU");
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    const result = await installReleaseRuntime(paths, {
      environment: { KOED_EMBEDDING_ACCELERATION: "auto" }
    });
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      coreId: report.recipeId
    });
  });
  it.each([
    "postgres/bin/postgres",
    "postgres/bin/initdb",
    "postgres/bin/pg_ctl",
    "postgres/bin/psql",
    "postgres/bin/pg_dump",
    "postgres/bin/pg_restore",
    "postgres/lib/vector.so",
    "postgres/lib/pgcrypto.so",
    "llama.cpp/llama-server",
    "llama.cpp/metal/llama-server"
  ])("rejects pinned archive missing %s before activation", async (omit) => {
    const { archive, catalog, root } = fixture("1.0.0", { omit });
    expect(() => verifyNativePayload(root, catalog.core)).toThrow(
      /missing required/i
    );
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    vi.spyOn(download, "fetchBounded").mockImplementation(
      async (_url, dest) => {
        copyFileSync(archive, dest);
      }
    );
    const probe = vi
      .spyOn(command, "nativeCommand")
      .mockResolvedValue("MTL0: Apple GPU");
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    await expect(
      installReleaseRuntime(paths, {
        environment: { KOED_EMBEDDING_ACCELERATION: "auto" }
      })
    ).rejects.toThrow(/missing required/i);
    expect(currentNativeId(paths)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
  it("retains directories that contain permitted nested data and licenses", () => {
    const { root, catalog } = fixture("1.0.0", {
      extraFiles: {
        "postgres/share/postgresql/timezone/Europe/London": Buffer.from("TZif"),
        "third-party-licenses/postgres/source/LICENSE": Buffer.from("license")
      }
    });
    expect(() => verifyNativePayload(root, catalog.core)).not.toThrow();
  });
  it("rejects a nonexecutable required PostgreSQL tool", () => {
    const { root, catalog } = fixture("1.0.0", {
      nonExecutable: "postgres/bin/initdb"
    });
    expect(() => verifyNativePayload(root, catalog.core)).toThrow(
      /missing required.*initdb/i
    );
  });
  it.each([
    "postgres/bin/unrelated",
    "postgres/share/unexpected",
    "llama.cpp/metal/unrelated",
    "third-party-licenses/unrelated/deep"
  ])(
    "rejects pinned archive and retained inventory with unrelated directory %s",
    async (extraDir) => {
      const { archive, catalog, root } = fixture("1.0.0", { extraDir });
      expect(() => verifyNativePayload(root, catalog.core)).toThrow(
        /unexpected native/i
      );
      vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(
        catalog
      );
      vi.spyOn(download, "fetchBounded").mockImplementation(
        async (_url, dest) => {
          copyFileSync(archive, dest);
        }
      );
      const probe = vi
        .spyOn(command, "nativeCommand")
        .mockResolvedValue("MTL0: Apple GPU");
      const paths = resolveKoedServerPaths({
        KOED_HOME: resolve(temp, "home")
      });
      await expect(
        installReleaseRuntime(paths, {
          environment: { KOED_EMBEDDING_ACCELERATION: "auto" }
        })
      ).rejects.toThrow(/unexpected native|unsafe native/i);
      expect(currentNativeId(paths)).toBeNull();
      expect(probe).not.toHaveBeenCalled();
    }
  );
  it("acquires authenticated archive, admits, probes Metal, activates and reuses selection", async () => {
    const { archive, catalog } = fixture("1.0.0");
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    const fetch = vi
      .spyOn(download, "fetchBounded")
      .mockImplementation(async (_url, dest) => {
        copyFileSync(archive, dest);
      });
    const probe = vi
      .spyOn(command, "nativeCommand")
      .mockImplementation(async (_binary, args) =>
        args[0] === "--list-devices"
          ? "Available devices:\n  MTL0: Apple GPU\n"
          : "version"
      );
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    const result = await installReleaseRuntime(paths, {
      environment: { KOED_EMBEDDING_ACCELERATION: "auto" }
    });
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      coreId: catalog.core.recipeId
    });
    expect(currentNativeId(paths)).toBe(result.selectionId);
    expect(probe).toHaveBeenCalledTimes(4);
    expect(probe).toHaveBeenCalledWith(
      expect.stringMatching(/llama-server$/),
      ["--list-devices"],
      expect.objectContaining({
        env: expect.objectContaining({
          KOED_LLAMA_SERVER_BACKEND: "metal",
          LLAMA_ARG_UI: "false"
        }) as unknown
      })
    );
    expect(
      probe.mock.calls.every(
        ([, , context]) => context.env.KOED_LLAMA_SERVER_BACKEND === "metal"
      )
    ).toBe(true);
    const again = await installReleaseRuntime(paths, {
      environment: { KOED_EMBEDDING_ACCELERATION: "auto" }
    });
    expect(again.changed).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("does not activate when Metal discovery fails or lists no Metal device", async () => {
    const { archive, catalog } = fixture("1.0.0");
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    vi.spyOn(download, "fetchBounded").mockImplementation(
      async (_url, dest) => {
        copyFileSync(archive, dest);
      }
    );
    const probe = vi
      .spyOn(command, "nativeCommand")
      .mockImplementation(async (_binary, args) => {
        if (args[0] === "--list-devices")
          return "Available devices:\n  BLAS: Accelerate\n  MTL0:\nwarning: no device\n";
        return "version";
      });
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    const options = { environment: { KOED_EMBEDDING_ACCELERATION: "auto" } };
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      /Metal.*device/i
    );
    expect(currentNativeId(paths)).toBeNull();
    probe.mockImplementation(async (_binary, args) => {
      if (args[0] === "--list-devices") throw new Error("backend unavailable");
      return "version";
    });
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      /Metal.*device/i
    );
    expect(currentNativeId(paths)).toBeNull();
  });
  it("rejects forced CUDA before acquisition and gives supported startup guidance", async () => {
    const { archive, catalog } = fixture("1.0.0");
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    const fetch = vi
      .spyOn(download, "fetchBounded")
      .mockImplementation(async (_url, dest) => {
        copyFileSync(archive, dest);
      });
    vi.spyOn(command, "nativeCommand").mockResolvedValue("MTL0: Apple GPU");
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    await expect(
      installReleaseRuntime(paths, {
        environment: { KOED_EMBEDDING_ACCELERATION: "cuda" }
      })
    ).rejects.toThrow(/CUDA.*macOS.*(?:auto|metal)/i);
    expect(fetch).not.toHaveBeenCalled();
    const policy = vi.spyOn(assets, "embeddingPolicy").mockReturnValue("cuda");
    await expect(
      installReleaseRuntime(paths, { environment: {} })
    ).rejects.toThrow(/CUDA.*macOS.*(?:auto|metal)/i);
    expect(fetch).not.toHaveBeenCalled();
    policy.mockRestore();
    await installReleaseRuntime(paths, {
      environment: { KOED_EMBEDDING_ACCELERATION: "auto" }
    });
    expect(() =>
      resolveSelectedCoreForStart(paths, {
        KOED_EMBEDDING_ACCELERATION: "cuda"
      })
    ).toThrow(/CUDA.*macOS.*(?:auto|metal)/i);
    try {
      resolveSelectedCoreForStart(paths, {
        KOED_EMBEDDING_ACCELERATION: "cuda"
      });
    } catch (error) {
      expect(String(error)).not.toContain("--with-cuda");
    }
  });
  it("rejects missing pin and cancelled installs before acquisition", async () => {
    const { catalog } = fixture("1.0.0");
    const get = vi
      .spyOn(catalogModule, "getNativeRuntimeCatalog")
      .mockImplementation(() => {
        throw new Error("no reviewed native runtime pin");
      });
    const fetch = vi.spyOn(download, "fetchBounded");
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    await expect(installReleaseRuntime(paths)).rejects.toThrow(
      /no reviewed native runtime pin/
    );
    get.mockReturnValue(catalog);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      installReleaseRuntime(paths, { signal: controller.signal })
    ).rejects.toThrow(/cancelled/);
    expect(fetch).not.toHaveBeenCalled();
    expect(currentNativeId(paths)).toBeNull();
  });
  it("rejects a corrupt archive without activating a selection", async () => {
    const { archive, catalog } = fixture("1.0.0");
    vi.spyOn(catalogModule, "getNativeRuntimeCatalog").mockReturnValue(catalog);
    vi.spyOn(download, "fetchBounded").mockImplementation(
      async (_url, dest) => {
        const bytes = readFileSync(archive);
        bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
        writeFileSync(dest, bytes);
      }
    );
    const probe = vi
      .spyOn(command, "nativeCommand")
      .mockResolvedValue("version");
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    await expect(
      installReleaseRuntime(paths, {
        environment: { KOED_EMBEDDING_ACCELERATION: "auto" }
      })
    ).rejects.toThrow(/digest mismatch/);
    expect(currentNativeId(paths)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
  it("keeps previous selection when update probe fails and rejects macOS CUDA before acquisition", async () => {
    const first = fixture("1.0.0"),
      second = fixture("1.1.0");
    const pin = vi
      .spyOn(catalogModule, "getNativeRuntimeCatalog")
      .mockReturnValue(first.catalog);
    let archive = first.archive;
    const fetch = vi
      .spyOn(download, "fetchBounded")
      .mockImplementation(async (_url, dest) => {
        copyFileSync(archive, dest);
      });
    const probe = vi
      .spyOn(command, "nativeCommand")
      .mockImplementation(async (_binary, args) =>
        args[0] === "--list-devices" ? "MTL0: Apple GPU" : "version"
      );
    const paths = resolveKoedServerPaths({ KOED_HOME: resolve(temp, "home") });
    const options = { environment: { KOED_EMBEDDING_ACCELERATION: "auto" } };
    const installed = await installReleaseRuntime(paths, options);
    pin.mockReturnValue(second.catalog);
    archive = second.archive;
    probe.mockImplementation(async (_binary, args) =>
      args[0] === "--list-devices"
        ? "Available devices:\n BLAS: Accelerate"
        : "version"
    );
    await expect(installReleaseRuntime(paths, options)).rejects.toThrow(
      /Metal device discovery failed/
    );
    expect(currentNativeId(paths)).toBe(installed.selectionId);
    const count = fetch.mock.calls.length;
    for (const cuda of ["with", "without"] as const)
      await expect(
        installReleaseRuntime(paths, { ...options, cuda })
      ).rejects.toThrow(/not supported on macOS/);
    expect(fetch).toHaveBeenCalledTimes(count);
  });
});
