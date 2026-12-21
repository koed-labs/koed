import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { assembleSignedMlx } from "./assemble-signed-mlx.mjs";

const team = "ABCDE12345";
const fingerprint = "A".repeat(40);
function fixture(t, signingTeam = team) {
  mkdirSync(resolve("scratch"), { recursive: true });
  const root = mkdtempSync(resolve("scratch/mlx-signing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    RUNNER_TEMP: root,
    VERSION: "1.2.3",
    DESKTOP_MACOS_APPLE_TEAM_ID: team,
    DESKTOP_MACOS_CSC_LINK: "ZmFrZQ==",
    DESKTOP_MACOS_CSC_KEY_PASSWORD: "test-password"
  };
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "security" && args[0] === "import")
      assert.equal(statSync(args[1]).mode & 0o777, 0o600);
    if (args[0] === "find-identity")
      return (
        " 1) " +
        fingerprint +
        ' "Developer ID Application: Test (' +
        signingTeam +
        ')"'
      );
  };
  return { root, env, calls, run };
}

test("MLX signing uses the isolated Developer ID keychain and verifies the team before cleanup", async (t) => {
  const { env, root, run, calls } = fixture(t);
  await assembleSignedMlx(env, run);
  const keychain = calls[0].at(-1);
  const assembly = calls.find(([command]) => command === process.execPath);
  assert.deepEqual(assembly.slice(-4), [
    "--swift-sign-identity",
    fingerprint,
    "--swift-sign-keychain",
    keychain
  ]);
  assert.ok(
    assembly.includes(join(root, "koed-native-runtime-release/koed-runtime"))
  );
  assert.ok(!assembly.includes(env.DESKTOP_MACOS_CSC_KEY_PASSWORD));
  assert.ok(!assembly.includes(env.DESKTOP_MACOS_CSC_LINK));
  const verify = calls.at(-2);
  assert.equal(verify[0], "codesign");
  assert.match(verify.at(-2), /subject\.OU\] = "ABCDE12345"/);
  assert.equal(
    verify.at(-1),
    join(root, "koed-mlx-release/koed-runtime/mlx/koed-mlx-server")
  );
  assert.deepEqual(calls.at(-1), ["security", "delete-keychain", keychain]);
  assert.deepEqual(readdirSync(root), []);
});

test("an unexpected team blocks MLX assembly and deletes temporary credentials", async (t) => {
  const { env, root, run, calls } = fixture(t, "OTHER12345");
  await assert.rejects(assembleSignedMlx(env, run), /identity invalid/);
  assert.ok(calls.every(([cmd]) => cmd === "security"));
  assert.equal(calls.at(-1)[1], "delete-keychain");
  assert.deepEqual(readdirSync(root), []);
});

test("signature verification failure blocks freezing and redacts command errors", async (t) => {
  const { env, root, run, calls } = fixture(t);
  await assert.rejects(
    assembleSignedMlx(env, async (command, args) => {
      if (command === "codesign")
        throw new Error(env.DESKTOP_MACOS_CSC_KEY_PASSWORD);
      return run(command, args);
    }),
    /^Error: Candidate signing failed: trusted signing operation failed$/
  );
  assert.equal(calls.at(-1)[1], "delete-keychain");
  assert.deepEqual(readdirSync(root), []);
});
