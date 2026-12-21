// Build a tagged writer without checking out another revision or loading
// the current workspace's @koed-labs packages into the historical writer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import process from "node:process";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../../..");
const tag = process.argv[2];
assert.match(tag ?? "", /^v1\.\d+\.\d+$/);
const ref = "refs/tags/" + tag;
const revision = execFileSync(
  "git",
  ["rev-parse", "--verify", ref + "^{commit}"],
  { cwd: root, encoding: "utf8" }
).trim();
const packages = [
  "packages/shared",
  "packages/core",
  "packages/db",
  "apps/worker"
];
mkdirSync(resolve(root, "scratch"), { recursive: true });
const release = mkdtempSync(resolve(root, "scratch/gguf-" + tag + "-"));
const archive = execFileSync(
  "git",
  [
    "archive",
    revision,
    ...packages,
    "tsconfig.base.json",
    "packages/koed-server/package.json"
  ],
  { cwd: root, maxBuffer: 128 * 1024 * 1024 }
);
execFileSync("tar", ["-xf", "-", "-C", release], { input: archive });
const version = JSON.parse(
  readFileSync(resolve(release, "packages/koed-server/package.json"), "utf8")
).version;
assert.equal("v" + version, tag);
const workspace = resolve(release, "node_modules/@koed-labs");
mkdirSync(workspace, { recursive: true });
for (const name of packages) {
  const target = resolve(release, name);
  const deps = resolve(root, name, "node_modules");
  const modules = resolve(target, "node_modules");
  mkdirSync(modules);
  for (const dep of readdirSync(deps)) {
    if (dep.startsWith(".") || dep === "@koed-labs" || dep === "@koed")
      continue;
    symlinkSync(resolve(deps, dep), resolve(modules, dep));
  }
  symlinkSync(target, resolve(workspace, name.split("/")[1]));
}
execFileSync(
  "pnpm",
  ["exec", "tsc", "-b", resolve(release, "packages/db/tsconfig.json")],
  {
    cwd: root,
    stdio: ["ignore", 2, 2]
  }
);
// Only load the configuration and embedding path. Starting the historical
// Worker process would connect unrelated queues and background services.
const worker = resolve(release, "apps/worker");
mkdirSync(resolve(worker, "dist"));
for (const module of ["env-config", "logging", "embedding-workflow"]) {
  const source = readFileSync(resolve(worker, "src", module + ".ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext
    }
  });
  writeFileSync(resolve(worker, "dist", module + ".js"), outputText);
}
for (const name of ["packages/db", "packages/core", "apps/worker"]) {
  const resolved = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      'process.stdout.write(import.meta.resolve("@koed-labs/shared"))'
    ],
    { cwd: resolve(release, name), encoding: "utf8" }
  );
  assert.equal(
    resolved,
    pathToFileURL(resolve(release, "packages/shared/dist/index.js")).href
  );
}
writeFileSync(
  resolve(release, "writer.json"),
  JSON.stringify({ tag, revision })
);
process.stdout.write(release + "\n");
