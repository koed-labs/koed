// Trusted, local build inputs only. This does not qualify a release artifact.
import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyInput } from "./manifest-lib.mjs";
import { vendorFiles, verifyDerived } from "./windows-utf8-manifest.mjs";
import { verifyWindowsDesktopEngines } from "./windows-desktop-engines.mjs";

const postgresFile = (path) =>
  (path.startsWith("bin/") && Object.hasOwn(vendorFiles, path.slice(4))) ||
  /^bin\/(icu[^/]+|lib(crypto-3-x64|iconv-2|intl-9|lz4|pq|ssl-3-x64|winpthread-1|xml2|xslt|zstd)|zlib1)\.dll$/.test(
    path
  ) ||
  /^lib\/(vector|pgcrypto|plpgsql|dict_snowball|[^/]+_and_[^/]+|euc2004_sjis2004)\.dll$/.test(
    path
  ) ||
  /^share\/([^/]+|(?:timezone|timezonesets|tsearch_data)\/.+)$/.test(path) ||
  /^share\/extension\/(plpgsql|pgcrypto|vector)(\.control|--[0-9.-]+\.sql)$/.test(
    path
  );

const cpuFile = (path) =>
  path === "llama-server.exe" ||
  /^(ggml|ggml-base|ggml-cpu-[a-z0-9]+|llama|llama-common|llama-server-impl|mtmd|libomp140\.x86_64)\.dll$/.test(
    path
  );

function selectFiles(source, destination, include, prefix = "") {
  if (!lstatSync(join(source, prefix)).isDirectory())
    throw new Error("Expected a plain engine input directory.");
  for (const entry of readdirSync(join(source, prefix), {
    withFileTypes: true
  })) {
    const name = prefix + entry.name;
    if (entry.isDirectory())
      selectFiles(source, destination, include, name + "/");
    else if (!entry.isFile())
      throw new Error("Unsupported engine input: " + name);
    else if (include(name)) {
      const target = join(destination, name);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(source, name), target, constants.COPYFILE_EXCL);
    }
  }
}

export function stageWindowsDesktopEngines(
  derived,
  cpu,
  llamaSource,
  redist,
  output
) {
  // Microsoft.VC.14.50.18.0.CRT.Redist.X64.base 14.50.35719.
  verifyInput(
    redist,
    "a4ab48822362df6e478eb4ed33bf825a07a6faacd6879c1e3d59929cd38b984b"
  );
  verifyDerived(derived);
  mkdirSync(output);
  const postgres = join(output, "postgres");
  const llama = join(output, "llama.cpp");
  selectFiles(join(derived, "pgsql"), postgres, postgresFile);
  selectFiles(join(derived, "licenses"), join(postgres, "licenses"), (name) =>
    ["postgresql.txt", "pgvector.txt"].includes(name)
  );
  selectFiles(cpu, llama, cpuFile);
  selectFiles(llamaSource, llama, (name) =>
    ["LICENSE", "licenses/LICENSE-jsonhpp"].includes(name)
  );
  // The two engines are installed independently, away from Koed.exe.
  // Each needs its own app-local runtime covered by its inventory pin.
  for (const name of [
    "msvcp140.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll"
  ]) {
    const bytes = execFileSync(
      join(process.env.SystemRoot, "System32/tar.exe"),
      [
        "-xOf",
        resolve(redist),
        "Contents/VC/Redist/MSVC/14.50.35710/x64/Microsoft.VC145.CRT/" + name
      ],
      { windowsHide: true }
    );
    for (const dir of [join(postgres, "bin"), llama])
      writeFileSync(join(dir, name), bytes, { flag: "wx" });
  }
  verifyWindowsDesktopEngines(output);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.length !== 7)
    throw new Error(
      "Expected: <derived-postgres> <cpu-directory> <llama-source> <x64-redist.vsix> <new-output>"
    );
  stageWindowsDesktopEngines(...process.argv.slice(2));
}
