import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
export async function buildCodecs(dir, pool) {
  const run = (bin, args) =>
    execFileSync(bin, args, { cwd: dir, encoding: "utf8" }).trim();
  const include = run("pg_config", ["--includedir-server"]);
  const prefix = resolve(include, "../../..");
  const extra = [];
  const samples = join(dir, "shapes-input");
  mkdirSync(samples, { mode: 0o700 });
  try {
    assert.equal(
      (await pool.query("show data_directory")).rows[0].data_directory,
      join(dir, "pg")
    );
    const rows = (
      await pool.query(
        `select raw_json::jsonb j from conversation_items
      union all select metadata::jsonb from conversation_items
      union all select payload::jsonb from memory_events
      union all select source_items_json::jsonb from memory_nodes`
      )
    ).rows;
    assert.ok(rows.length > 100 && rows.length < 2000);
    const shape = (v) =>
      typeof v === "string"
        ? ""
        : typeof v === "number"
          ? 0
          : Array.isArray(v)
            ? v.map(shape)
            : v && typeof v === "object"
              ? Object.fromEntries(
                  Object.entries(v).map(([k, x]) => [k, shape(x)])
                )
              : v;
    for (const [i, { j }] of rows.entries())
      writeFileSync(
        join(samples, String(i)),
        JSON.stringify(shape(j)).replaceAll('":', '": ').replaceAll(",", ", "),
        { mode: 0o600 }
      );
    run("zstd", [
      "-q",
      "--train",
      "--maxdict=8192",
      "-r",
      samples,
      "-o",
      "shapes"
    ]);
    run("ld", ["-r", "-b", "binary", "shapes", "-o", "shapes.o"]);
    extra.push(
      "-DLAB_DICT",
      "shapes.o",
      "-Wl,-z,noexecstack",
      "-Wl,-Bsymbolic"
    );
  } finally {
    rmSync(samples, { recursive: true });
  }

  for (const [source, output, flags] of [
    ["vector", "vec.so", []],
    ["vector", "prefix.so", ["-DLAB_NIBBLE"]],
    ["key", "tags.so", ["-DLAB_TAGS"]],
    ["key", "names.so", ["-DLAB_TAGS", "-DLAB_FIELD_NAMES"]],
    ["frame", "frame.so", []],
    ["json", "strings.so", []],
    ["json", "study_dict.so", extra]
  ]) {
    run("cc", [
      "-Wall",
      "-O2",
      "-fPIC",
      "-shared",
      "-I" + include,
      "-I" + prefix + "/include",
      join(import.meta.dirname, "native", source + ".c"),
      ...flags,
      "-L" + prefix + "/lib",
      "-Wl,-rpath," + prefix + "/lib",
      "-lzstd",
      "-o",
      output
    ]);
  }
}
