// Run in the pinned x64 developer prompt, from a fresh checkout.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync
} from "node:fs";
import { join, resolve } from "node:path";
import pins from "../windows-native-addon/build-inputs.json" with { type: "json" };
import sources from "./sources.linux-x64.json" with { type: "json" };
import { verifyInput } from "./manifest-lib.mjs";
import { inputs, stage } from "./windows-postgres-stage.mjs";
import { mtHash, transform } from "./windows-utf8-manifest.mjs";
import { stageWindowsDesktopEngines } from "./stage-windows-desktop-engines.mjs";

const root = resolve(import.meta.dirname, "../..");
const scratch = join(root, "scratch");
const engines = join(scratch, "windows-engines");
const sdk = pins.windowsSdkVersion;
const mt = join(
  process.env["ProgramFiles(x86)"] ?? "",
  "Windows Kits/10/bin",
  sdk,
  "x64/mt.exe"
);
if (
  process.platform !== "win32" ||
  process.arch !== "x64" ||
  process.versions.node !== pins.nodeVersion ||
  process.env.VSCMD_ARG_TGT_ARCH !== "x64" ||
  process.env.VCToolsVersion !== pins.vcToolsVersion ||
  process.env.WindowsSDKVersion?.replace(/\\$/, "") !== sdk
)
  throw new Error(
    "Use the x64 developer prompt, MSVC " +
      pins.vcToolsVersion +
      ", SDK " +
      sdk +
      " and Node " +
      pins.nodeVersion
  );
if (existsSync(engines) || existsSync(join(scratch, "windows-native")))
  throw new Error(
    "Move existing scratch/windows-engines and scratch/windows-native aside first."
  );
verifyInput(mt, mtHash);
// Servicing updates can replace the compiler without changing VCToolsVersion.
// Only the original toolset produces the pinned pgvector DLL.
const where = join(process.env.SystemRoot, "System32/where.exe");
for (const [name, hash] of Object.entries(pins.toolSha256)) {
  const executable = name.endsWith(".dll") ? "cl.exe" : name;
  const first = execFileSync(where, [executable], { encoding: "utf8" }).split(
    /\r?\n/
  )[0];
  verifyInput(resolve(first, "..", name), hash);
}
const hook = join(
  root,
  "node_modules/.pnpm/node-gyp@12.4.0/node_modules/node-gyp/src/win_delay_load_hook.cc"
);
verifyInput(hook, pins.nodeGypDelayHookSha256);
mkdirSync(scratch, { recursive: true });
const work = mkdtempSync(join(scratch, "win-"));
const system = join(process.env.SystemRoot, "System32");
const run = (command, args) =>
  execFileSync(command, args, { stdio: "inherit" });
function fetchInput(name, { url, sha256 }) {
  const file = join(work, name);
  console.log("Fetching " + name);
  run(join(system, "curl.exe"), [
    "-q",
    "--proto",
    "=https",
    "-fsSL",
    "--retry",
    "3",
    "--output",
    file,
    url
  ]);
  verifyInput(file, sha256);
  return file;
}

try {
  const node = "https://nodejs.org/dist/v" + pins.nodeVersion;
  const headers = fetchInput("headers.tar.gz", {
    url: node + "/node-v" + pins.nodeVersion + "-headers.tar.gz",
    sha256: pins.nodeHeadersSha256
  });
  const nodeLib = fetchInput("node.lib", {
    url: node + "/win-x64/node.lib",
    sha256: pins.nodeImportLibrarySha256
  });
  const electronLib = fetchInput("electron-node.lib", {
    url:
      "https://electronjs.org/headers/v" +
      pins.electronVersion +
      "/win-x64/node.lib",
    sha256: pins.electronX64ImportLibrarySha256
  });
  const pg = join(work, "pg");
  stage({
    postgresBinary: fetchInput("pg.zip", inputs.postgresBinary),
    postgresSource: fetchInput("pg.tar.gz", inputs.postgresSource),
    pgvectorSource: fetchInput("vector.tar.gz", inputs.pgvectorSource),
    outDir: pg
  });
  const derived = join(work, "derived");
  transform({ input: pg, output: derived, tool: mt });
  const cpu = join(work, "cpu");
  mkdirSync(cpu);
  const binary = fetchInput("cpu.zip", {
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b10514/llama-b10514-bin-win-cpu-x64.zip",
    sha256: "8fe85957a2fcf783a9ded10699515632099b4648b419fa6f145c0cd7fb80f1e6"
  });
  const source = fetchInput("llama.tar.gz", sources.llamaCppCuda);
  const tar = join(system, "tar.exe");
  run(tar, ["-xf", binary, "-C", cpu]);
  run(tar, [
    "-xf",
    source,
    "-C",
    work,
    "llama.cpp-b10514/LICENSE",
    "llama.cpp-b10514/licenses/LICENSE-jsonhpp"
  ]);
  const redist = fetchInput("redist.vsix", {
    url: "https://download.visualstudio.microsoft.com/download/pr/a424e95b-20f6-4af6-844f-9d9a806080a7/a4ab48822362df6e478eb4ed33bf825a07a6faacd6879c1e3d59929cd38b984b/Microsoft.VC.14.50.18.0.CRT.Redist.X64.base.vsix",
    sha256: "a4ab48822362df6e478eb4ed33bf825a07a6faacd6879c1e3d59929cd38b984b"
  });
  const staged = join(work, "engines");
  stageWindowsDesktopEngines(
    derived,
    cpu,
    join(work, "llama.cpp-b10514"),
    redist,
    staged
  );
  run(process.execPath, [
    join(root, "scripts/windows-native-addon/build.mjs"),
    headers,
    nodeLib,
    electronLib,
    hook
  ]);
  renameSync(staged, engines);
  console.log("KOED_NATIVE_RUNTIME_SOURCE_DIR=" + engines);
} finally {
  rmSync(work, { recursive: true, force: true });
}
