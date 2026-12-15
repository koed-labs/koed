import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join, resolve } from "node:path";
import pins from "./build-inputs.json" with { type: "json" };

const source = import.meta.dirname;
const digest = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
function verify(path, expected) {
  if (digest(path) !== expected)
    throw new Error("Unexpected build input: " + path);
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(command + " failed: " + (result.stderr ?? result.status));
  return result.stdout;
}

function toolchain() {
  const programs = process.env["ProgramFiles(x86)"];
  const where = join(programs, "Microsoft Visual Studio/Installer/vswhere.exe");
  const suffix = "VC/Tools/MSVC/" + pins.vcToolsVersion;
  let vc;
  for (const product of ["Microsoft.VisualStudio.Product.BuildTools", "*"]) {
    const roots = run(
      where,
      [
        "-products",
        product,
        "-version",
        "[17.0,18.0)",
        "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property",
        "installationPath",
        "-utf8"
      ],
      { encoding: "utf8" }
    );
    vc = roots
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((root) => join(root, suffix))
      .find((dir) => existsSync(join(dir, "bin/Hostx64/x64/cl.exe")));
    if (vc) break;
  }
  if (!vc)
    throw new Error(
      "Install the Visual Studio 2022 x64 C++ Build Tools " +
        pins.vcToolsVersion
    );
  const bin = join(vc, "bin/Hostx64/x64");
  const sdk = join(programs, "Windows Kits/10");
  const lib = join(sdk, "Lib", pins.windowsSdkVersion);
  const compiler = join(bin, "cl.exe");
  const tools =
    digest(compiler) === pins.tool34436Sha256["cl.exe"]
      ? pins.tool34436Sha256
      : pins.toolSha256;
  for (const [name, hash] of Object.entries(tools))
    verify(join(bin, name), hash);
  for (const [name, hash] of Object.entries(pins.sdkLibrarySha256))
    verify(join(lib, "um/x64", name), hash);
  const system = process.env.SystemRoot;
  return {
    compiler,
    env: {
      SystemRoot: system,
      WINDIR: system,
      PATH: [bin, join(system, "System32")].join(";"),
      INCLUDE: [
        join(vc, "include"),
        ...["ucrt", "um", "shared"].map((name) =>
          join(sdk, "Include", pins.windowsSdkVersion, name)
        )
      ].join(";"),
      LIB: [
        join(vc, "lib/x64"),
        join(lib, "um/x64"),
        join(lib, "ucrt/x64")
      ].join(";")
    }
  };
}

function build(work, headers, nodeLib, electronLib, hook) {
  const { compiler, env } = toolchain();
  const compile = (...args) =>
    run(compiler, ["/nologo", "/std:c++17", "/EHsc", "/Brepro", ...args], {
      cwd: work,
      env: { ...env, TEMP: work, TMP: work },
      stdio: "inherit"
    });
  const tar = join(env.SystemRoot, "System32/tar.exe");
  for (const name of [
    "node_api.h",
    "node_api_types.h",
    "js_native_api.h",
    "js_native_api_types.h"
  ]) {
    const member = "node-v" + pins.nodeVersion + "/include/node/" + name;
    writeFileSync(join(work, name), run(tar, ["-xOzf", headers, member]));
  }
  copyFileSync(hook, join(work, "win_delay_load_hook.cc"));
  copyFileSync(
    join(source, "electron-delay-hook.cc"),
    join(work, "electron-delay-hook.cc")
  );
  // Desktop loads these helpers before the engine runtime is available.
  compile("/c", "/MT", "/Fodelay-hook.obj", "electron-delay-hook.cc");
  const output = join(work, "windows-native");
  const record = {
    target: "win32-x64",
    electronVersion: pins.electronVersion,
    sources: {},
    files: {}
  };
  const stage = (file, relative) => {
    renameSync(join(work, file), join(output, relative));
    record.files[relative] = digest(join(output, relative));
    return record.files[relative];
  };
  for (const name of [
    "held-root",
    "dpapi",
    "desktop-bundle",
    "desktop-launcher",
    "electron-delay-hook"
  ])
    record.sources[name] = digest(join(source, name + ".cc"));
  for (const target of ["node", "electron"]) {
    const electron = target === "electron";
    const dir = join(output, target);
    mkdirSync(dir, { recursive: true });
    const profile = {
      target,
      version: electron ? pins.electronVersion : pins.nodeVersion
    };
    copyFileSync(electron ? electronLib : nodeLib, join(work, "node.lib"));
    for (const name of electron
      ? ["held-root", "dpapi", "desktop-bundle"]
      : ["held-root", "dpapi"]) {
      copyFileSync(join(source, name + ".cc"), join(work, "component.cc"));
      verify(join(work, "component.cc"), record.sources[name]);
      // The import library and delay-load hook must match the host process.
      compile(
        "/LD",
        "/MT",
        "/I.",
        "/Fo" + name + ".obj",
        "/Fe" + name + ".node",
        "component.cc",
        ...(electron && name === "held-root"
          ? ["/DKOED_ELECTRON", "user32.lib"]
          : []),
        ...(electron ? ["delay-hook.obj"] : []),
        "node.lib",
        "advapi32.lib",
        "bcrypt.lib",
        "crypt32.lib",
        "/link",
        "/Brepro",
        "/IMPLIB:" + name + ".lib",
        ...(electron ? ["/DELAYLOAD:node.exe", "delayimp.lib"] : [])
      );
      const hash = stage(name + ".node", target + "/" + name + ".node");
      if (name !== "desktop-bundle") profile[name] = hash;
    }
    writeFileSync(join(dir, "build.json"), JSON.stringify(profile));
  }
  mkdirSync(join(output, "launchers"));
  for (const file of ["koed-capture-hook.exe", "koed.exe"]) {
    compile(
      "/W4",
      "/WX",
      "/O2",
      "/MT",
      ...(file === "koed.exe" ? ["/DKOED_DESKTOP_CLI"] : []),
      "/Folauncher.obj",
      "/Fe" + file,
      join(source, "desktop-launcher.cc"),
      "/link",
      "/Brepro"
    );
    stage(file, "launchers/" + file);
  }
  for (const [name, hash] of Object.entries(record.sources))
    verify(join(source, name + ".cc"), hash);
  writeFileSync(
    join(output, "build.json"),
    JSON.stringify(record, null, 2) + "\n"
  );
  return output;
}

if (
  process.platform !== "win32" ||
  process.arch !== "x64" ||
  process.versions.node !== pins.nodeVersion
)
  throw new Error("Use native Windows x64 Node " + pins.nodeVersion);
if (process.argv.length !== 6)
  throw new Error(
    "Usage: node build.mjs <node-headers.tar.gz> <node.lib> <electron-node.lib> <win_delay_load_hook.cc>"
  );
const args = process.argv.slice(2).map((path) => resolve(path));
verify(process.execPath, pins.nodeExecutableSha256);
verify(args[0], pins.nodeHeadersSha256);
verify(args[1], pins.nodeImportLibrarySha256);
verify(args[2], pins.electronX64ImportLibrarySha256);
verify(args[3], pins.nodeGypDelayHookSha256);
const scratch = resolve(source, "../../scratch");
const destination = join(scratch, "windows-native");
if (existsSync(destination))
  throw new Error(
    "Move the previous scratch/windows-native build before rebuilding."
  );
mkdirSync(scratch, { recursive: true });
const work = mkdtempSync(join(scratch, "native-build-"));
try {
  renameSync(build(work, ...args), destination);
} finally {
  rmSync(work, { recursive: true, force: true });
}
