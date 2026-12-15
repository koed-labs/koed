import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sha256File, verifyInput } from "./manifest-lib.mjs";

// Run from an x64 Visual Studio developer prompt. These pins identify build
// inputs, not a qualified release artifact.
export const inputs = {
  postgresBinary: {
    url: "https://get.enterprisedb.com/postgresql/postgresql-17.6-1-windows-x64-binaries.zip",
    sha256: "d378882abd001a186735acd6f6ba716bca6ccd192e800412d4fd15ed25376b3e",
    checksumSource: "https://github.com/EnterpriseDB/edb-installers/issues/744"
  },
  postgresSource: {
    url: "https://ftp.postgresql.org/pub/source/v17.6/postgresql-17.6.tar.gz",
    sha256: "2910b85283674da2dae6ac13fe5ebbaaf3c482446396cba32e6728d3cc736d86"
  },
  pgvectorSource: {
    url: "https://github.com/pgvector/pgvector/archive/refs/tags/v0.8.3.tar.gz",
    sha256: "dc080c511a6354a1628eb19f9bc8e77ce880dde16c889744a6814c8c0006e36c"
  }
};

export function buildToolEnvironment(base, pgroot, work) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (
      ["CL", "_CL_", "LINK", "_LINK_", "PG_CFLAGS"].includes(key.toUpperCase())
    )
      delete env[key];
  }
  return {
    ...env,
    PGROOT: pgroot,
    CC: "cl",
    CL: `/experimental:deterministic "/pathmap:${work}=."`,
    LINK: "/Brepro"
  };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    ...options,
    encoding: "utf8",
    windowsHide: true
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} failed: ${result.error?.message ?? result.stderr ?? result.status}`
    );
  }
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

export function stage({
  postgresBinary,
  postgresSource,
  pgvectorSource,
  outDir,
  platform = process.platform,
  arch = process.arch
}) {
  if (platform !== "win32" || arch !== "x64")
    throw new Error("Requires native Windows x64 Node.js");
  const destination = resolve(outDir);
  if (existsSync(destination)) throw new Error("Output path must not exist");
  for (const [path, input] of [
    [postgresBinary, inputs.postgresBinary],
    [postgresSource, inputs.postgresSource],
    [pgvectorSource, inputs.pgvectorSource]
  ]) {
    verifyInput(path, input.sha256);
  }
  const parent = dirname(destination);
  const work = mkdtempSync(join(parent, ".koed-windows-postgres-"));
  try {
    const payload = join(work, "payload");
    const source = join(work, "source");
    mkdirSync(payload);
    mkdirSync(source);
    run("tar.exe", [
      "-xf",
      resolve(postgresBinary),
      "-C",
      payload,
      "pgsql/bin",
      "pgsql/lib",
      "pgsql/include",
      "pgsql/share"
    ]);
    run("tar.exe", ["-xf", resolve(pgvectorSource), "-C", source]);
    run("tar.exe", [
      "-xf",
      resolve(postgresSource),
      "-C",
      source,
      "postgresql-17.6/COPYRIGHT"
    ]);
    const pgroot = join(payload, "pgsql");
    const vector = join(source, "pgvector-0.8.3");
    const env = buildToolEnvironment(process.env, pgroot, work);
    const tools = {};
    for (const name of ["cl.exe", "link.exe", "nmake.exe"]) {
      const path = run("where.exe", [name], { env }).split(/\r?\n/)[0];
      tools[name] = { path, sha256: sha256File(path) };
    }
    const makeVersion = run("nmake.exe", ["/?"], { env })
      .split(/\r?\n/)
      .slice(0, 3)
      .join("\n");
    run("nmake.exe", ["/F", "Makefile.win"], { cwd: vector, env });
    run("nmake.exe", ["/F", "Makefile.win", "install"], { cwd: vector, env });
    for (const file of [
      "bin/initdb.exe",
      "bin/pg_ctl.exe",
      "bin/psql.exe",
      "lib/vector.dll",
      "lib/pgcrypto.dll",
      "share/extension/vector.control",
      "share/extension/pgcrypto.control"
    ]) {
      if (!existsSync(join(pgroot, file)))
        throw new Error(`Missing staged file: ${file}`);
    }
    const licenses = join(payload, "licenses");
    mkdirSync(licenses);
    copyFileSync(
      join(source, "postgresql-17.6", "COPYRIGHT"),
      join(licenses, "postgresql.txt")
    );
    copyFileSync(join(vector, "LICENSE"), join(licenses, "pgvector.txt"));
    writeFileSync(
      join(payload, "provenance.json"),
      JSON.stringify(
        {
          target: "windows-x64",
          inputs,
          tools,
          compilerFlags: [
            "/experimental:deterministic",
            "/pathmap:<temporary-work>=."
          ],
          linkerFlags: ["/Brepro"],
          makeVersion,
          qualification:
            "Unqualified local staging candidate; not a release asset. PostgreSQL binary dependencies require license inventory and relocation, signing, and native runtime validation."
        },
        null,
        2
      ) + "\n"
    );
    if (existsSync(destination))
      throw new Error("Output path appeared during staging");
    renameSync(payload, destination);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function main(args) {
  if (args.length !== 4)
    throw new Error(
      "Usage: node windows-postgres-stage.mjs <postgres-binary.zip> <postgres-source.tar.gz> <pgvector-source.tar.gz> <new-output-directory>"
    );
  stage({
    postgresBinary: args[0],
    postgresSource: args[1],
    pgvectorSource: args[2],
    outDir: args[3]
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
