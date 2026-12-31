import type { Command } from "commander";
import type { SwitchConsent, SwitchTarget } from "./embedding-switch.js";
import type { KoedServerCliDependencies } from "./cli-contract.js";
import { resolveKoedServerPaths } from "./paths.js";

interface RuntimeOptions {
  provider: string;
  dependencyMode?: string;
  json?: boolean;
  runtimeRoot?: string;
  requireModel?: boolean;
  withCuda?: boolean;
  confirmCpuSwitch?: string;
  confirmMlxSwitch?: string;
  checkMlxSwitch?: boolean;
  checkGgufIndex?: boolean;
  checkEmbeddingSwitch?: string;
  confirmEmbeddingSwitch?: string;
  withoutCuda?: boolean;
}

async function withRuntimeCancellation<T>(
  action: (signal: AbortSignal) => Promise<T>
) {
  const controller = new AbortController();
  const cancel = () =>
    controller.abort(new Error("Native runtime operation cancelled."));
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    return await action(controller.signal);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

// Runtime actions deliberately do not import the service dispatcher.
export const runRuntimeCommand = async (
  operation: "status" | "install" | "validate",
  options: RuntimeOptions,
  dependencies: KoedServerCliDependencies
): Promise<number> => {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  try {
    let consent: SwitchConsent | undefined;
    const check = options.checkEmbeddingSwitch;
    const confirm = options.confirmEmbeddingSwitch;
    if (check !== undefined || confirm !== undefined) {
      if (
        options.provider !== "release" ||
        options.checkGgufIndex ||
        options.checkMlxSwitch ||
        options.confirmCpuSwitch !== undefined ||
        options.confirmMlxSwitch !== undefined ||
        options.withCuda ||
        options.withoutCuda ||
        (check !== undefined &&
          (operation !== "status" ||
            !/^(mlx-metal|gguf-metal|gguf-cpu)$/.test(check))) ||
        (confirm !== undefined &&
          (operation !== "install" ||
            !/^(mlx-metal|gguf-metal|gguf-cpu):[a-f0-9]{64}$/.test(confirm)))
      )
        throw new Error(
          "Review one release target with --check-embedding-switch, then use --confirm-embedding-switch <target>:<plan-id> alone."
        );
      if (confirm) {
        const [target, planId] = confirm.split(":");
        consent = { target: target as SwitchTarget, planId: planId! };
      }
    }
    if (
      options.confirmMlxSwitch !== undefined &&
      (operation !== "install" ||
        options.provider !== "release" ||
        !/^[a-f0-9]{64}$/.test(options.confirmMlxSwitch) ||
        options.confirmCpuSwitch !== undefined ||
        options.withCuda ||
        options.withoutCuda)
    )
      throw new Error(
        "Review the MLX switch with runtime status --provider release --check-mlx-switch --json and supply its plan ID alone."
      );
    if (
      options.checkGgufIndex &&
      (operation !== "status" ||
        options.provider !== "release" ||
        options.checkMlxSwitch)
    )
      throw new Error(
        "Use runtime status --provider release --check-gguf-index alone."
      );
    if (
      options.checkMlxSwitch &&
      (operation !== "status" || options.provider !== "release")
    )
      throw new Error(
        "An MLX migration check requires runtime status --provider release."
      );
    if (
      options.confirmCpuSwitch !== undefined &&
      (operation !== "install" ||
        options.provider !== "release" ||
        !/^[a-f0-9]{64}$/.test(options.confirmCpuSwitch))
    )
      throw new Error(
        "Review runtime status --provider release --json and provide the current Swift MLX selection ID."
      );
    if (options.withCuda && options.withoutCuda)
      throw new Error("--with-cuda and --without-cuda are mutually exclusive.");
    if (
      (options.withCuda || options.withoutCuda) &&
      (operation !== "install" || options.provider !== "release")
    )
      throw new Error(
        "CUDA asset flags require runtime install --provider release --dependency-mode bundled-local."
      );
    if (
      options.provider !== "homebrew" &&
      options.provider !== "packaged" &&
      options.provider !== "release"
    )
      throw new Error("--provider must be homebrew, packaged, or release.");
    if (operation === "install" && options.dependencyMode !== "bundled-local")
      throw new Error(
        "runtime install requires --dependency-mode bundled-local."
      );
    const paths = (dependencies.resolvePaths ?? resolveKoedServerPaths)();
    const loadEnvironment =
      dependencies.loadEnvironment ??
      (await import("./env-file.js")).loadRepoEnv;
    const environment = {
      ...loadEnvironment(paths.repoRoot),
      ...Object.fromEntries(
        // An explicitly empty CUDA mask hides all GPUs.
        Object.entries(process.env).filter(
          ([key, value]) => key === "CUDA_VISIBLE_DEVICES" || value?.trim()
        )
      )
    };
    let result: { ok: boolean; message: string };
    if (options.provider === "release") {
      if (dependencies.desktopRuntimeCapability)
        throw new Error("Use Koed Desktop to manage its runtime.");
      const release = await import("./runtime-release.js");
      if (operation === "validate") {
        if (process.platform !== "darwin" && !options.runtimeRoot?.trim())
          throw new Error("Provide a trusted staged runtime directory.");
        const root = options.runtimeRoot ?? "";
        release.assertReleaseHost();
        if (process.platform === "darwin" && options.runtimeRoot !== undefined)
          throw new Error("CUDA runtime validation is not supported on macOS.");
        const { withStoppedRuntime } =
          await import("./generation-lifecycle.js");
        const { resolveKoedRuntimeOwner } = await import("./app-runtime.js");
        const { validateStagedCuda } =
          await import("./runtime-release-validation.js");
        result = await withRuntimeCancellation((signal) =>
          withStoppedRuntime(paths, resolveKoedRuntimeOwner(), async () =>
            process.platform === "darwin"
              ? release.validateInstalledMacRuntime(paths, environment, signal)
              : validateStagedCuda(paths, root, environment, {
                  signal,
                  requireModel: options.requireModel === true
                })
          )
        );
      } else if (check) {
        const { previewEmbeddingSwitch } =
          await import("./embedding-switch.js");
        const { resolveKoedRuntimeOwner } = await import("./app-runtime.js");
        const plan = await previewEmbeddingSwitch(
          paths,
          environment,
          resolveKoedRuntimeOwner(),
          check as SwitchTarget
        );
        result = {
          ...plan,
          ok: plan.allowed,
          message: plan.allowed
            ? [
                `Switch from ${plan.current} (${plan.currentPolicy}) to ${plan.destination} and keep ${plan.coverage.verified + plan.coverage.historical} compatible sources.`,
                `Model ${plan.modelCached ? "cached" : "required"}, runtime ${plan.runtimeCached ? "cached" : "required"}. Download ${plan.downloadBytes} bytes. Allow ${plan.requiredFreeBytes} free bytes (${plan.availableFreeBytes} available).`,
                `Confirm with --confirm-embedding-switch ${plan.destination}:${plan.planId}`
              ].join(" ")
            : plan.reason
        };
      } else if (options.checkGgufIndex) {
        const { auditInstalledGguf } = await import("./mlx-migration.js");
        const { resolveKoedRuntimeOwner } = await import("./app-runtime.js");
        result = {
          ok: true,
          ...(await auditInstalledGguf(
            paths,
            environment,
            resolveKoedRuntimeOwner()
          ))
        };
      } else if (options.checkMlxSwitch) {
        const { previewMlxTransition } = await import("./mlx-migration.js");
        const { resolveKoedRuntimeOwner } = await import("./app-runtime.js");
        const plan = await previewMlxTransition(
          paths,
          environment,
          resolveKoedRuntimeOwner()
        );
        result = {
          ...plan,
          ok: plan.allowed,
          message: plan.allowed
            ? [
                plan.downloadBytes
                  ? `Download ${plan.downloadBytes} bytes.`
                  : "No download needed.",
                `Allow ${plan.requiredFreeBytes} free bytes.`,
                "Existing memories stay searchable. MLX will process new memories and searches, and rankings may change. This switch is one-way.",
                `Confirm with --confirm-mlx-switch ${plan.planId}`
              ].join(" ")
            : plan.reason
        };
      } else if (operation === "status")
        result = release.collectReleaseRuntimeStatus(paths, environment);
      else {
        let last = 0;
        result = await withRuntimeCancellation((signal) =>
          release.installReleaseRuntime(paths, {
            signal,
            confirmCpuSwitch: options.confirmCpuSwitch,
            confirmMlxSwitch: options.confirmMlxSwitch,
            confirmEmbeddingSwitch: consent,
            cuda: options.withCuda
              ? "with"
              : options.withoutCuda
                ? "without"
                : "preserve",
            environment,
            progress(event) {
              if (
                Date.now() - last < 1000 &&
                event.transferredBytes !== event.totalBytes
              )
                return;
              last = Date.now();
              stderr.write(
                `Downloading native runtime asset: ${event.transferredBytes} of ${event.totalBytes ?? "unknown"} bytes\n`
              );
            }
          })
        );
      }
    } else if (options.provider === "packaged") {
      const execute =
        operation === "status"
          ? (dependencies.collectPackagedRuntimeStatus ??
            (await import("./runtime-packaged.js"))
              .collectPackagedRuntimeStatus)
          : (dependencies.installPackagedRuntime ??
            (await import("./runtime-packaged.js")).installPackagedRuntime);
      result = execute(paths, environment);
    } else {
      const execute =
        operation === "status"
          ? (dependencies.collectRuntimeStatus ??
            (await import("./runtime-homebrew.js"))
              .collectHomebrewRuntimeStatus)
          : (dependencies.installRuntime ??
            (await import("./runtime-homebrew.js")).installHomebrewRuntime);
      result = execute(paths, environment);
    }
    stdout.write(
      options.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : `${result.message}\n${"executionPolicy" in result ? `Embedding execution policy: ${String(result.executionPolicy)}.\n` : ""}`
    );
    return result.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason =
      error instanceof Error && "reason" in error ? error.reason : undefined;
    if (options.json)
      stdout.write(
        `${JSON.stringify({ ok: false, error: message, reason }, null, 2)}\n`
      );
    else stderr.write(`${message}\n`);
    return 1;
  }
};

export const registerRuntimeCommands = (
  program: Command,
  dependencies: KoedServerCliDependencies,
  complete: (code: number) => void
): void => {
  const runtime = program
    .command("runtime")
    .description("Manage local runtime dependencies");
  runtime.action(() => runtime.outputHelp());
  runtime
    .command("compatibility")
    .description(
      "Inspect embedding contract eligibility only, without reading a database or authorising an operation"
    )
    .requiredOption(
      "--query <producer>",
      "Consumer contract digest or gguf-cpu, gguf-metal, gguf-cuda, mlx-metal"
    )
    .requiredOption(
      "--document <producer>",
      "Stored document contract digest or producer name"
    )
    .option("--json", "Emit JSON output")
    .action(
      async (options: { query: string; document: string; json?: boolean }) => {
        const { describeEmbeddingPair } = await import("@koed-labs/shared");
        const report = describeEmbeddingPair(options.query, options.document);
        const stdout = dependencies.stdout ?? process.stdout;
        stdout.write(
          options.json
            ? JSON.stringify({ scope: "contract_only", ...report }) + "\n"
            : [
                "Embedding contracts only. This check grants no access or import authority.",
                `Space  ${report.space}`,
                `Policy  ${report.revision}`,
                `Recall  ${report.recall}`,
                `Completed work  ${report.work}`,
                `Artifact import  ${report.import}`,
                ""
              ].join("\n")
        );
        complete(report.recall === "unknown_contract" ? 1 : 0);
      }
    );
  runtime
    .command("validate")
    .description(
      "Verify the installed release embedding runtime on macOS or a trusted staged CPU/CUDA runtime on Linux while stopped"
    )
    .option(
      "--runtime-root <directory>",
      "Trusted directory containing llama.cpp/cpu and llama.cpp/cuda; its binaries will execute"
    )
    .option(
      "--require-model",
      "Require CPU/GPU inference with the already installed embedding model"
    )
    .option("--json", "Emit JSON output")
    .action(async (options: Omit<RuntimeOptions, "provider">) => {
      complete(
        await runRuntimeCommand(
          "validate",
          { ...options, provider: "release" },
          dependencies
        )
      );
    });
  for (const operation of ["status", "install"] as const) {
    const command = runtime
      .command(operation)
      .description(
        operation === "status"
          ? "Show runtime installation status"
          : "Install local runtime dependencies explicitly"
      )
      .option(
        "--provider <provider>",
        "Runtime provider: homebrew, packaged, or release",
        "homebrew"
      )
      .option(
        "--dependency-mode <mode>",
        "Dependency mode; installation requires bundled-local"
      )
      .option("--json", "Emit JSON output")
      .action(async (options: RuntimeOptions) => {
        complete(await runRuntimeCommand(operation, options, dependencies));
      });
    if (operation === "status")
      command
        .option(
          "--check-embedding-switch <target>",
          "Review a stopped installation for mlx-metal, gguf-metal or gguf-cpu"
        )
        .option(
          "--check-gguf-index",
          "Audit the stopped GGUF index without changing engines"
        )
        .option(
          "--check-mlx-switch",
          "Verify the stopped GGUF index and show a one-way MLX migration plan"
        );
    if (operation === "install")
      command
        .option(
          "--confirm-embedding-switch <target:plan-id>",
          "Apply a verified runtime switch after reviewing its plan"
        )
        .option(
          "--confirm-mlx-switch <plan-id>",
          "Switch the reviewed GGUF installation to MLX without re-embedding"
        )
        .option(
          "--confirm-cpu-switch <selection-id>",
          "Switch a stopped, empty Swift MLX home to llama-server and GGUF after reviewing runtime status"
        )
        .option(
          "--with-cuda",
          "Install the pinned CUDA add-on with its compatible CPU core"
        )
        .option(
          "--without-cuda",
          "Select CPU only and retain the previous payloads"
        )
        .addHelpText(
          "after",
          "\nExample:\n  koed runtime install --provider homebrew --dependency-mode bundled-local --json"
        );
  }
};
