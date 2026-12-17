// Build on the same platform and architecture as the study participants.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { build } from "esbuild";
const { values } = parseArgs({
  options: Object.fromEntries(
    ["node", "postgres", "pg-license", "vector-license", "out"].map((k) => [
      k,
      { type: "string" }
    ])
  )
});
const { node, postgres, out } = values;
if (
  !node ||
  !postgres ||
  !out ||
  !values["pg-license"] ||
  !values["vector-license"]
)
  throw Error(
    "Supply --node, --postgres, --pg-license, --vector-license and a new --out directory"
  );
if (process.platform !== "darwin" || process.arch !== "arm64")
  throw Error("This build targets Apple silicon");
const root = path.resolve(out),
  lib = path.join(root, "lib");
if (fs.existsSync(root)) throw Error("Choose an empty build destination");
fs.mkdirSync(lib, { recursive: true });
const copy = (src, dest) =>
  fs.cpSync(src, path.join(lib, dest), {
    recursive: true,
    verbatimSymlinks: true
  });
execFileSync("/usr/bin/clang", [
  "-Os",
  "-Wall",
  "-Werror",
  "scripts/recommendations-study/clone.c",
  "-o",
  path.join(lib, "clone")
]);
copy(node, "node");
copy(path.resolve(node, "../../LICENSE"), "licenses/Node.txt");
copy(values["pg-license"], "licenses/PostgreSQL.txt");
copy(values["vector-license"], "licenses/pgvector.txt");
copy("LICENSE", "licenses/Koed.txt");
for (const file of [
  "postgres",
  "pg_controldata",
  "pg_dump",
  "pg_restore",
  "initdb"
])
  copy(path.join(postgres, "bin", file), "pg/bin/" + file);
for (const dir of ["share", "lib"]) copy(path.join(postgres, dir), "pg/" + dir);
for (const file of [
  "node",
  ...fs.readdirSync(lib + "/pg/bin").map((x) => "pg/bin/" + x),
  "pg/lib/vector.so"
]) {
  const linked = execFileSync("/usr/bin/otool", ["-L", lib + "/" + file], {
    encoding: "utf8"
  });
  if (
    /\s\/(?:opt|Users|private|usr\/local)\//.test(
      linked.split("\n").slice(1).join("\n")
    )
  )
    throw Error("Use relocatable binaries");
}
for (const f of fs.readdirSync(lib + "/pg", { recursive: true })) {
  const p = path.join(lib, "pg", f);
  if (
    fs.lstatSync(p).isSymbolicLink() &&
    !fs.realpathSync(p).startsWith(lib + "/pg/")
  )
    throw Error("External runtime link");
}
copy(
  "prompts/ai-client/worker-developer.md",
  "prompts/ai-client/worker-developer.md"
);
for (const f of fs
  .readdirSync("packages/db/drizzle")
  .filter((f) => f.endsWith(".sql"))
  .concat("meta/_journal.json"))
  copy("packages/db/drizzle/" + f, "drizzle/" + f);
const result = await build({
  entryPoints: ["scripts/recommendations-study/main.mjs"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  metafile: true,
  legalComments: "eof",
  outfile: lib + "/study.mjs",
  external: ["pg-native"],
  banner: {
    js: 'import { createRequire as koedRequire } from "node:module"; const require = koedRequire(import.meta.url);'
  }
});
const notices = new Set();
for (const f of Object.keys(result.metafile.inputs)) {
  if (!f.includes("node_modules/")) continue;
  let folder = path.dirname(f);
  while (folder.includes("node_modules/")) {
    const name = fs
      .readdirSync(folder)
      .find((n) => /^licen[cs]e(?:\.\w+)?$/i.test(n));
    if (name) {
      notices.add(fs.readFileSync(path.join(folder, name), "utf8"));
      break;
    }
    folder = path.dirname(folder);
  }
}
fs.writeFileSync(
  lib + "/licenses/Dependencies.txt",
  [...notices].join("\n\n-----\n\n")
);
fs.writeFileSync(
  root + "/koed-recommendations-study",
  '#!/bin/sh\nset -eu\nunset NODE_OPTIONS NODE_PATH KOED_PROMPT_DIR\nbase=$(CDPATH= cd -P "$(dirname "$0")" && pwd)\nexec "$base/lib/node" "$base/lib/study.mjs" "$@"\n',
  { mode: 0o755 }
);
fs.copyFileSync("scripts/recommendations-study/README.md", root + "/README.md");
execFileSync(root + "/koed-recommendations-study", ["--help"], {
  stdio: "inherit",
  cwd: root
});
const archive = root + ".tar.gz";
execFileSync(
  "/usr/bin/tar",
  ["-czf", archive, "-C", path.dirname(root), path.basename(root)],
  { env: { ...process.env, COPYFILE_DISABLE: "1" } }
);
const sum = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
fs.writeFileSync(
  archive + ".sha256",
  sum + "  " + path.basename(archive) + "\n"
);
console.log(archive, sum);
