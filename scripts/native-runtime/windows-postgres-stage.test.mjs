import { createHash } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  existsSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildToolEnvironment,
  inputs,
  stage
} from "./windows-postgres-stage.mjs";
import { verifyInput } from "./manifest-lib.mjs";

test("isolates compiler options and maps the temporary build path", () => {
  const env = buildToolEnvironment(
    {
      Cl: "unexpected",
      _CL_: "unexpected",
      link: "unexpected",
      _LINK_: "unexpected",
      PG_CFLAGS: "unexpected",
      PATH: "toolchain"
    },
    "C:\\stage\\pgsql",
    "C:\\temporary build"
  );
  assert.equal(env.Cl, undefined);
  assert.equal(env._CL_, undefined);
  assert.equal(env.link, undefined);
  assert.equal(env._LINK_, undefined);
  assert.equal(env.PG_CFLAGS, undefined);
  assert.equal(
    env.CL,
    '/experimental:deterministic "/pathmap:C:\\temporary build=."'
  );
  assert.equal(env.LINK, "/Brepro");
  assert.equal(env.PATH, "toolchain");
});

test("checks input content against its expected digest", (t) => {
  const root = mkdtempSync(join(tmpdir(), "koed-windows-input-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "input");
  writeFileSync(file, "known contents");
  const digest = createHash("sha256").update("known contents").digest("hex");
  assert.doesNotThrow(() => verifyInput(file, digest));
  assert.throws(() => verifyInput(file, "0".repeat(64)), /SHA-256 mismatch/);
  assert.match(inputs.postgresBinary.checksumSource, /EnterpriseDB/);
});

test("rejects unsupported hosts and existing outputs before touching inputs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "koed-windows-output-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, "existing");
  mkdirSync(destination);
  const options = {
    postgresBinary: "missing",
    postgresSource: "missing",
    pgvectorSource: "missing",
    outDir: destination
  };
  assert.throws(
    () => stage({ ...options, platform: "linux", arch: "x64" }),
    /Requires native Windows/
  );
  assert.throws(
    () => stage({ ...options, platform: "win32", arch: "arm64" }),
    /Requires native Windows/
  );
  assert.throws(
    () => stage({ ...options, platform: "win32", arch: "x64" }),
    /must not exist/
  );
  assert.equal(existsSync(destination), true);
});
