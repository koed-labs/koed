import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { transform, verifyDerived } from "./windows-utf8-manifest.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "koed-transform-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "input");
  const bin = join(input, "pgsql", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "initdb.exe"), "vendor");
  const tool = join(root, "mt.exe");
  writeFileSync(tool, "tool");
  const config = {
    platform: "win32",
    arch: "x64",
    toolHash: digest("tool"),
    vendorFiles: { "initdb.exe": digest("vendor") },
    spawnSync: (_tool, args) => {
      const path = args[3].slice("-outputresource:".length, -";#1".length);
      appendFileSync(path, "-derived");
      return { status: 0 };
    }
  };
  return { root, input, tool, config };
}

test("preserves the input, records and checks derived bytes", (t) => {
  const { root, input, tool, config } = fixture(t);
  const output = join(root, "output");
  transform({ input, output, tool }, config);
  const second = join(root, "second");
  transform({ input, output: second, tool }, config);
  assert.deepEqual(
    verifyDerived(second, config).files,
    verifyDerived(output, config).files
  );
  assert.equal(
    readFileSync(join(input, "pgsql", "bin", "initdb.exe"), "utf8"),
    "vendor"
  );
  assert.equal(
    verifyDerived(output, config).files["initdb.exe"].outputSha256,
    digest("vendor-derived")
  );
  appendFileSync(join(output, "pgsql", "bin", "initdb.exe"), "tamper");
  assert.throws(() => verifyDerived(output, config), /Derived binary mismatch/);
});

test("rejects mismatched vendor bytes and refuses existing outputs", (t) => {
  const { root, input, tool, config } = fixture(t);
  const output = join(root, "output");
  writeFileSync(join(input, "pgsql", "bin", "initdb.exe"), "different");
  assert.throws(
    () => transform({ input, output, tool }, config),
    /Vendor binary mismatch/
  );
  mkdirSync(output);
  assert.throws(
    () => transform({ input, output, tool }, config),
    /Output path must not exist/
  );
  assert.throws(
    () => transform({ input, output: join(input, "nested"), tool }, config),
    /outside the input tree/
  );
});
