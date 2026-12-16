import { execFile } from "node:child_process";
import process from "node:process";
import console from "node:console";
import { promisify } from "node:util";
import { readFile, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepare, digest, PINS, createPrivateDirectory } from "./context.mjs";

const execute = promisify(execFile);
async function command(file, args, options = {}) {
  return (
    await execute(file, args, { maxBuffer: 32 * 1024 * 1024, ...options })
  ).stdout;
}
async function privateJson(file, value) {
  await writeFile(file, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx"
  });
}
export async function build(input) {
  if (input.allowDirty !== undefined && typeof input.allowDirty !== "boolean")
    throw new Error("allowDirty must be explicitly boolean");
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(input.label))
    throw new Error("Invalid ownership label");
  const output = input.output;
  await createPrivateDirectory(output);
  if (
    !input.allowDirty &&
    (
      await command("git", ["status", "--porcelain"], { cwd: input.repository })
    ).trim()
  )
    throw new Error("Canonical runtime build requires clean committed source");
  const provenanceModule = pathToFileURL(
    path.join(input.repository, "packages/evals/dist/benchmark/provenance.js")
  ).href;
  const { repositoryProvenance } = await import(provenanceModule);
  const source = await repositoryProvenance(input.repository);
  const context = path.join(output, "context");
  const hashes = await prepare({ ...input, output: context });
  await privateJson(path.join(output, "preparation.json"), {
    schema_version: "koed-runtime-preparation-v1",
    ...source,
    ...hashes,
    llama_archive_sha256: PINS.llamaArchive,
    base: PINS.base
  });
  const iid = path.join(output, "image.id");
  const baseArgs = [
    "build",
    "--platform",
    "linux/amd64",
    "--label",
    `koed.benchmark.run=${input.label}`,
    "--build-arg",
    `LLAMA_ARCHIVE_SHA256=${PINS.llamaArchive}`
  ];
  const args = [...baseArgs, "--target", "payload", "--iidfile", iid, context];
  // Build logs contain only public source/dependency output, never execution credentials.
  let result;
  try {
    result = await execute("docker", args, { maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    await writeFile(
      path.join(output, "build.log"),
      String(error.stdout ?? "") + String(error.stderr ?? ""),
      { mode: 0o600, flag: "wx" }
    );
    throw new Error("Runtime build failed; inspect private build.log", {
      cause: error
    });
  }
  await writeFile(
    path.join(output, "build.log"),
    result.stdout + result.stderr,
    { mode: 0o600, flag: "wx" }
  );
  let id = (await readFile(iid, "utf8")).trim();
  await chmod(iid, 0o600);
  if (!/^sha256:[a-f0-9]{64}$/.test(id))
    throw new Error("Invalid built image ID");
  const image = JSON.parse(
    await command("docker", ["image", "inspect", id])
  )[0];
  if (image.Os !== "linux" || image.Architecture !== "amd64")
    throw new Error("Unexpected image platform");
  const name = `koed-runtime-receipt-${input.label}`;
  let container;
  async function cleanupReceipt() {
    const state = JSON.parse(
      await command("docker", ["inspect", "--size", container])
    )[0];
    if (
      state.Image !== id ||
      state.Config.Labels["koed.benchmark.run"] !== input.label ||
      state.State.Running
    )
      throw new Error("Refusing uncertain receipt container cleanup");
    await privateJson(path.join(output, "receipt-container.json"), {
      id: state.Id,
      image: state.Image,
      labels: state.Config.Labels,
      running: false,
      reclaimed_writable_bytes: state.SizeRw
    });
    await command("docker", ["rm", container]);
  }
  try {
    container = (
      await command("docker", [
        "create",
        "--name",
        name,
        "--label",
        `koed.benchmark.run=${input.label}`,
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "64",
        "--memory",
        "512m",
        "--cpus",
        "1",
        id,
        "--version"
      ])
    ).trim();
    await command("docker", [
      "cp",
      `${container}:/opt/koed/runtime-files.json`,
      path.join(output, "runtime-files.json")
    ]);
  } finally {
    if (container) await cleanupReceipt();
  }
  const artifactBytes = await readFile(path.join(output, "runtime-files.json"));
  await chmod(path.join(output, "runtime-files.json"), 0o600);
  const files = JSON.parse(artifactBytes);
  const binary = (name, version, extra = {}) => {
    const file = "/usr/local/bin/" + name;
    const entry = files.find((entry) => entry.path === file);
    if (!entry || !/^[a-f0-9]{64}$/.test(entry.sha256))
      throw new Error("Missing native binary attestation");
    return { version, sha256: entry.sha256, path: file, ...extra };
  };
  for (const [name, pin] of [
    ["codex", PINS.codex],
    ["codex-code-mode-host", PINS.code_mode_host],
    ["claude", PINS.claude],
    ["bwrap", PINS.bwrap]
  ]) {
    if (binary(name, "").sha256 !== pin)
      throw new Error(
        "Installed native binary hash differs from public asset pin"
      );
  }
  const finalIid = path.join(output, "image.final.id");
  const finalArgs = [
    ...baseArgs,
    "--target",
    "runtime",
    "--iidfile",
    finalIid,
    "--build-arg",
    `ARTIFACT_SHA256=${digest(artifactBytes)}`,
    "--build-arg",
    `TOKENIZER_SHA256=${binary("llama-tokenize", "b9850").sha256}`,
    "--build-arg",
    `LLAMA_SERVER_SHA256=${binary("llama-server", "b9850").sha256}`,
    context
  ];
  const finalResult = await execute("docker", finalArgs, {
    maxBuffer: 64 * 1024 * 1024
  });
  await writeFile(
    path.join(output, "label-build.log"),
    finalResult.stdout + finalResult.stderr,
    { mode: 0o600, flag: "wx" }
  );
  id = (await readFile(finalIid, "utf8")).trim();
  await chmod(finalIid, 0o600);
  if (!/^sha256:[a-f0-9]{64}$/.test(id))
    throw new Error("Invalid final image ID");
  const finalImage = JSON.parse(
    await command("docker", ["image", "inspect", id])
  )[0];
  if (
    finalImage.Config.User !== "1000:1000" ||
    finalImage.Os !== "linux" ||
    finalImage.Architecture !== "amd64" ||
    JSON.stringify(finalImage.RootFS.Layers) !==
      JSON.stringify(image.RootFS.Layers)
  )
    throw new Error(
      "Label stage changed runtime payload or clean execution identity"
    );
  const labels = finalImage.Config.Labels;
  if (labels["koed.benchmark.artifact-sha256"] !== digest(artifactBytes))
    throw new Error("Runtime artifact label mismatch");
  for (const [key, name] of Object.entries({
    codex: "codex",
    code_mode_host: "codex-code-mode-host",
    claude: "claude",
    bwrap: "bwrap",
    tokenizer: "llama-tokenize",
    llama_server: "llama-server"
  })) {
    if (
      labels[`koed.benchmark.binary-sha256.${key}`] !== binary(name, "").sha256
    )
      throw new Error("Runtime binary label mismatch");
  }
  const manifest = {
    schema_version: "koed-benchmark-container-runtime-v1",
    image: { reference: id, id, platform: "linux/amd64" },
    source: {
      repository_commit: source.repository_commit,
      repository_fingerprint: source.source_fingerprint,
      execution_fingerprint: source.execution_fingerprint,
      ...hashes,
      artifact_sha256: digest(artifactBytes)
    },
    binaries: {
      codex: binary("codex", "0.163.0"),
      code_mode_host: binary("codex-code-mode-host", "0.163.0"),
      claude: binary("claude", "2.1.304"),
      bwrap: binary("bwrap", "codex-rust-v0.163.0", {
        source_commit: PINS.codexSourceCommit,
        source_release: PINS.bwrapRelease,
        source_archive_sha256: PINS.bwrapArchive
      }),
      tokenizer: binary("llama-tokenize", "b9850", {
        source_commit: PINS.llamaCommit
      }),
      llama_server: binary("llama-server", "b9850", {
        source_commit: PINS.llamaCommit
      })
    },
    clean_policy: "koed-clean-container-v1"
  };
  const after = await repositoryProvenance(input.repository);
  if (!input.allowDirty && JSON.stringify(source) !== JSON.stringify(after))
    throw new Error(
      "Source or build changed during image build; candidate cannot be finalized"
    );
  await privateJson(
    path.join(
      output,
      input.allowDirty
        ? "runtime-manifest.candidate.json"
        : "runtime-manifest.json"
    ),
    manifest
  );
  return manifest;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    console.log(
      JSON.stringify(
        await build(JSON.parse(await readFile(process.argv[2], "utf8")))
      )
    );
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Runtime preparation failed"
    );
    process.exitCode = 1;
  }
}
