import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import process from "node:process";
import console from "node:console";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL, URL } from "node:url";

export const PINS = Object.freeze({
  base: "node:24.15.0-bookworm-slim@sha256:152aceace5c03e2597988763165ee33e3fd3633636db0fc983cd2e126b02cfde",
  llamaCommit: "4f31eedb0ccf546b7e8d6bb243b170f12522f54d",
  llamaArchive:
    "537e725e64f1457874a8d9d984575b203471e1b0a476ad5eee481b057fc0df54",
  codex: "399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215",
  code_mode_host:
    "8724d73ec190536233ab4628d24a071bfbcf27e5124f08fe35129f26fe48b916",
  claude: "ea0f135784631619a7a409d07322ecec964f9cc4fd377508ed1ba3f141f27912",
  bwrap: "77360cb751ccedc5971391444ac86a8a33c15b04d6b4a6fe45f5d25496e62c4c",
  bwrapArchive:
    "bcc196b1d25dc2c2b912dcedf780b562deb0552f3c50648761ced145c3466a23",
  bwrapRelease:
    "https://github.com/openai/codex/releases/download/rust-v0.163.0/bwrap-x86_64-unknown-linux-musl.tar.gz",
  codexSourceCommit: "83086188ae0614bd882818ff1aa23f3194962012"
});
const roots = [
  "packages/evals",
  "apps/api",
  "apps/worker",
  "apps/embedding-service",
  "packages/core",
  "packages/db",
  "packages/mcp-server",
  "packages/koed-server",
  "packages/shared",
  "packages/koed"
];
const runtimePrompts = new Set([
  "mcp-server-instructions.md",
  "memory-answer-tool-description.md",
  "memory-answer-worker.md",
  "session-title.md",
  "lcm-summary-leaf.md",
  "lcm-summary-rollup.md",
  "lcm-summary-partial.md",
  "lcm-summary-reduce.md",
  "ai-client/memory-answer-base.md",
  "ai-client/memory-answer-developer.md",
  "ai-client/worker-developer.md",
  "ai-client/lcm-summary-base.md",
  "ai-client/session-title-base.md",
  "ai-client/eval-base.md",
  "evals/lcm-summary-semantic-judge.md"
]);
export function allowed(file) {
  if (
    file
      .split("/")
      .some((p) =>
        ["..", ".git", "node_modules", "dist", "planning"].includes(p)
      )
  )
    return false;
  if (
    [
      "package.json",
      "LICENSE",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.base.json"
    ].includes(file)
  )
    return true;
  if (file === "packages/evals/src/benchmark/codex-seccomp-profile.NOTICE")
    return true;
  if (file.startsWith("prompts/"))
    return runtimePrompts.has(file.slice("prompts/".length));
  const root = roots.find((r) => file.startsWith(r + "/"));
  if (!root) return false;
  const rest = file.slice(root.length + 1);
  if (
    /^(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|release-version\.mjs|release-version\.d\.mts)$/.test(
      rest
    )
  )
    return true;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rest)) return false;
  return (
    /^(?:src|scripts|drizzle|integrations\/pi)\//.test(rest) &&
    /\.(?:[cm]?[jt]sx?|json|sql)$/.test(rest)
  );
}
export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
export async function hashFile(file) {
  if (!(await lstat(file)).isFile())
    throw new Error("Expected regular public file");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}
export async function stagePublicAsset(file, target, expected) {
  if (
    typeof file !== "string" ||
    !/^[a-f0-9]{64}$/.test(expected) ||
    !(await lstat(file)).isFile() ||
    (await realpath(file)) !== path.resolve(file)
  )
    throw new Error("Invalid regular public asset");
  const bytes = await readFile(file);
  if (digest(bytes) !== expected) throw new Error("Public asset hash mismatch");
  await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
}
export async function createPrivateDirectory(output) {
  if (!path.isAbsolute(output) || path.normalize(output) !== output)
    throw new Error("Output must be canonical absolute path");
  const parent = path.dirname(output);
  let current = path.parse(parent).root;
  for (const component of parent
    .slice(current.length)
    .split("/")
    .filter(Boolean)) {
    current = path.join(current, component);
    if (!(await lstat(current)).isDirectory())
      throw new Error("Output ancestors must be real directories");
  }
  const stat = await lstat(parent);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
    throw new Error("Output parent must be private and owned");
  await mkdir(output, { mode: 0o700 });
}
export async function fileManifest(root) {
  const { readdir } = await import("node:fs/promises");
  const files = [];
  async function walk(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name)
    )) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile())
        files.push({
          path: path.relative(root, file),
          sha256: digest(await readFile(file))
        });
      else
        throw new Error(
          "Context must contain only regular files and directories"
        );
    }
  }
  await walk(root);
  return files;
}
export async function validateStagedProjectReferences(workspace) {
  workspace = path.resolve(workspace);
  const visited = new Set();
  async function visit(configPath) {
    configPath = path.resolve(configPath);
    if (!configPath.startsWith(`${workspace}${path.sep}`))
      throw new Error(
        "TypeScript project configuration escapes staged workspace"
      );
    if ((await lstat(configPath)).isDirectory())
      configPath = path.join(configPath, "tsconfig.json");
    if (visited.has(configPath)) return;
    if (!(await lstat(configPath)).isFile())
      throw new Error("Staged TypeScript configuration must be a regular file");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    visited.add(configPath);
    for (const reference of config.references ?? [])
      await visit(path.resolve(path.dirname(configPath), reference.path));
    for (const base of typeof config.extends === "string"
      ? [config.extends]
      : (config.extends ?? [])) {
      if (!base.startsWith("."))
        throw new Error("Staged TypeScript base must be workspace-relative");
      await visit(path.resolve(path.dirname(configPath), base));
    }
  }
  for (const root of ["packages/evals", "apps/embedding-service"])
    await visit(path.join(workspace, root, "tsconfig.json"));
  return [...visited].map((file) => path.relative(workspace, file)).sort();
}
export async function prepare({
  repository,
  output,
  codex,
  codeModeHost,
  claude,
  bwrap,
  llamaArchive,
  llamaArchiveSha256,
  allowDirty = false
}) {
  if (!path.isAbsolute(output) || path.normalize(output) !== output)
    throw new Error("Context output must be canonical absolute path");
  if (llamaArchiveSha256 !== PINS.llamaArchive)
    throw new Error("Unapproved llama.cpp archive");
  await createPrivateDirectory(output); // Exclusive: never overwrite an existing context.
  const sourceFiles = await stageSources(
    repository,
    path.join(output, "workspace"),
    allowDirty
  );
  await validateStagedProjectReferences(path.join(output, "workspace"));
  // Explicit experimental condition input, never a native HOME/global instruction.
  execFileSync(
    "git",
    ["ls-files", "--error-unmatch", "prompts/codex-global-agent-guidance.md"],
    { cwd: repository }
  );
  const guidanceSource = path.join(
    await realpath(repository),
    "prompts/codex-global-agent-guidance.md"
  );
  if (
    !(await lstat(guidanceSource)).isFile() ||
    (await realpath(guidanceSource)) !== guidanceSource
  )
    throw new Error(
      "Canonical guidance source must be a regular repository file"
    );
  const guidanceBytes = await readFile(guidanceSource);
  sourceFiles.push({
    path: "prompts/codex-global-agent-guidance.md",
    sha256: digest(guidanceBytes)
  });
  const guidanceTarget = path.join(
    output,
    "workspace/packages/evals/prompts/codex-global-agent-guidance.md"
  );
  await mkdir(path.dirname(guidanceTarget), { mode: 0o700 });
  await writeFile(guidanceTarget, guidanceBytes, { mode: 0o600, flag: "wx" });
  for (const root of roots) {
    const target = path.join(output, "workspace", root, "package.json");
    const manifest = JSON.parse(await readFile(target, "utf8"));
    manifest.files =
      root === "packages/koed"
        ? ["release-version.mjs", "release-version.d.mts", "package.json"]
        : [
            "dist/**/*",
            "package.json",
            ...(root === "packages/evals"
              ? ["prompts/codex-global-agent-guidance.md"]
              : []),
            ...(root === "packages/mcp-server" ? ["integrations/pi/**/*"] : []),
            ...(root === "packages/db" ? ["drizzle/**/*"] : [])
          ];
    await writeFile(target, JSON.stringify(manifest, null, 2) + "\n");
  }
  const assets = {
    codex: [codex, PINS.codex],
    "codex-code-mode-host": [codeModeHost, PINS.code_mode_host],
    claude: [claude, PINS.claude],
    bwrap: [bwrap, PINS.bwrap],
    "llama.tar.gz": [llamaArchive, llamaArchiveSha256]
  };
  await mkdir(path.join(output, "assets"), { mode: 0o700 });
  for (const [name, [file, expected]] of Object.entries(assets)) {
    await stagePublicAsset(file, path.join(output, "assets", name), expected);
  }
  for (const file of ["Dockerfile", "finalize.mjs", "native-pty-smoke.mjs"])
    await writeFile(
      path.join(output, file),
      await readFile(new URL(file, import.meta.url)),
      { mode: 0o600, flag: "wx" }
    );
  await writeFile(
    path.join(output, "source-files.json"),
    JSON.stringify(sourceFiles) + "\n",
    { mode: 0o600 }
  );
  return {
    staging_sha256: digest(
      JSON.stringify(await fileManifest(path.join(output, "workspace")))
    ),
    build_context_sha256: digest(JSON.stringify(await fileManifest(output)))
  };
}
export async function stageSources(repository, output, allowDirty = false) {
  const rootPath = await realpath(repository);
  await createPrivateDirectory(output);
  const listed = [
    ...new Set(
      execFileSync(
        "git",
        [
          "ls-files",
          ...(allowDirty ? ["--cached", "--others", "--exclude-standard"] : []),
          "-z"
        ],
        { cwd: repository }
      )
        .toString()
        .split("\0")
        .filter(allowed)
    )
  ].sort();
  const sourceFiles = [];
  for (const file of listed) {
    const source = path.join(rootPath, file);
    if (!(await lstat(source)).isFile() || (await realpath(source)) !== source)
      throw new Error("Source input is not a regular file");
    const bytes = await readFile(source);
    sourceFiles.push({ path: file, sha256: digest(bytes) });
    const target = path.join(output, file);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
  }
  return sourceFiles;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const input = JSON.parse(await readFile(process.argv[2], "utf8"));
  console.log(JSON.stringify(await prepare(input)));
}
