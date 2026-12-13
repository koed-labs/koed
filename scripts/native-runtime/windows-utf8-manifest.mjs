// The Windows build needs UTF-8 paths in every bundled PostgreSQL tool.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "./manifest-lib.mjs";

export const manifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </windowsSettings>
  </application>
</assembly>
`;
export const vendorFiles = {
  "initdb.exe":
    "96da800ec12faed19209c7f9e21231c3dca2dcb12d2215751e18b0b9df20cec1",
  "postgres.exe":
    "54e7e05939e61f3462e3fd295bc12292623ad3cf010c02ae9cc3295a64b0770f",
  "pg_ctl.exe":
    "4343536036689feb178461c559cc71c1003d11d9a7b9191ddd13e1fb835481f4",
  "pg_config.exe":
    "25abf679449561c2b6bcabb23c935e2b7735af2faa98f293dd6baeb2284df3b5",
  "pg_dump.exe":
    "9de05135412affb6bcb6c0e1be6c39ca90de7af27a5c7d7fbb98f2af1b25ae3e",
  "pg_restore.exe":
    "d62e3e9384c6664c07770c2baf47a6a4beed586820086b0ab80546d9d73b1d45",
  "psql.exe": "dd76d288073bd17cca68d67a03127af6a6f0b235d3fac8f2cb28d0292a76e803"
};
export const mtHash =
  "bdf6f52ef1a4409f93ae66959776794df6911bc4864fd15d608bdcd096323daf";

function rejectLinks(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`Symbolic link in input: ${path}`);
  if (stat.isDirectory())
    for (const entry of readdirSync(path)) rejectLinks(join(path, entry));
  else if (!stat.isFile()) throw new Error(`Unsupported input entry: ${path}`);
}

export function verifyDerived(root, test = {}) {
  const evidence = JSON.parse(
    readFileSync(join(root, "utf8-transform.json"), "utf8")
  );
  if (
    evidence.schema !== 1 ||
    evidence.toolSha256 !== (test.toolHash ?? mtHash) ||
    evidence.manifestSha256 !==
      createHash("sha256").update(manifest).digest("hex")
  )
    throw new Error("Invalid UTF-8 transform metadata");
  for (const [name, expected] of Object.entries(
    test.vendorFiles ?? vendorFiles
  )) {
    const entry = evidence.files?.[name];
    if (
      entry?.inputSha256 !== expected ||
      !/^[0-9a-f]{64}$/.test(entry?.outputSha256 ?? "") ||
      sha256File(join(root, "pgsql", "bin", name)) !== entry.outputSha256
    )
      throw new Error(`Derived binary mismatch: ${name}`);
  }
  return evidence;
}

export function transform({ input, output, tool }, test = {}) {
  if (
    (test.platform ?? process.platform) !== "win32" ||
    (test.arch ?? process.arch) !== "x64"
  )
    throw new Error("Requires native Windows x64");
  const source = resolve(input);
  const destination = resolve(output);
  const toolPath = resolve(tool);
  const child = relative(source, destination);
  if (!child || (!child.startsWith("..") && !isAbsolute(child)))
    throw new Error("Output must be outside the input tree");
  if (existsSync(destination)) throw new Error("Output path must not exist");
  rejectLinks(source);
  const expectedToolHash = test.toolHash ?? mtHash;
  if (sha256File(toolPath) !== expectedToolHash)
    throw new Error("Unrecognized mt.exe hash");
  const expectedFiles = test.vendorFiles ?? vendorFiles;
  for (const [name, expected] of Object.entries(expectedFiles))
    if (sha256File(join(source, "pgsql", "bin", name)) !== expected)
      throw new Error(`Vendor binary mismatch: ${name}`);
  const work = mkdtempSync(join(dirname(destination), ".koed-windows-utf8-"));
  try {
    const payload = join(work, "payload");
    cpSync(source, payload, {
      recursive: true,
      errorOnExist: true,
      force: false
    });
    const manifestPath = join(work, "utf8.manifest");
    writeFileSync(manifestPath, manifest, { flag: "wx" });
    const files = {};
    for (const [name, expected] of Object.entries(expectedFiles)) {
      const path = join(payload, "pgsql", "bin", name);
      if (sha256File(path) !== expected)
        throw new Error(`Copied vendor binary mismatch: ${name}`);
      const result = (test.spawnSync ?? spawnSync)(
        toolPath,
        ["-nologo", "-manifest", manifestPath, `-outputresource:${path};#1`],
        { encoding: "utf8", windowsHide: true }
      );
      if (result.error || result.status !== 0)
        throw new Error(
          `mt.exe failed for ${name}: ${result.error?.message ?? result.stderr}`
        );
      files[name] = { inputSha256: expected, outputSha256: sha256File(path) };
      if (files[name].outputSha256 === expected)
        throw new Error(`mt.exe did not change ${name}`);
    }
    writeFileSync(
      join(payload, "utf8-transform.json"),
      JSON.stringify(
        {
          schema: 1,
          qualification:
            "Experimental derived binaries; not vendor originals or qualified release assets. Other input files and third-party licenses are not authenticated by this transform.",
          toolSha256: expectedToolHash,
          manifestSha256: createHash("sha256").update(manifest).digest("hex"),
          files
        },
        null,
        2
      ) + "\n",
      { flag: "wx" }
    );
    if (existsSync(destination))
      throw new Error("Output path appeared during staging");
    renameSync(payload, destination);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    if (process.argv.length !== 5)
      throw new Error(
        "Usage: node windows-utf8-manifest.mjs <staged-input> <new-output> <pinned-mt.exe>"
      );
    transform({
      input: process.argv[2],
      output: process.argv[3],
      tool: process.argv[4]
    });
    verifyDerived(resolve(process.argv[3]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
