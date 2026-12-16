import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyNativePty } from "./native-pty-smoke.mjs";

test("loads the deployed API dependency and completes a native PTY command", async () => {
  const load = (name) => {
    assert.equal(name, "node-pty");
    return {
      spawn(command, args, options) {
        assert.equal(command, "/bin/sh");
        assert.deepEqual(args, ["-c", "exit 0"]);
        assert.equal(options.cwd, "/tmp");
        return {
          onExit(callback) {
            Promise.resolve().then(() => callback({ exitCode: 0, signal: 0 }));
          }
        };
      }
    };
  };
  await verifyNativePty({ load });
});

test("resolves the API's PTY dependency through a symlinked deployed virtual store", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-pty-deployment-"));
  try {
    const modules = path.join(root, "node_modules");
    const virtualModules = path.join(modules, ".pnpm/api/node_modules");
    const api = path.join(virtualModules, "@koed-labs/api");
    const dependency = path.join(virtualModules, "node-pty");
    await mkdir(api, { recursive: true });
    await mkdir(dependency);
    await mkdir(path.join(modules, "@koed-labs"));
    await writeFile(
      path.join(api, "package.json"),
      JSON.stringify({ name: "@koed-labs/api" })
    );
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "node-pty", main: "index.cjs" })
    );
    await writeFile(
      path.join(dependency, "index.cjs"),
      `
      exports.spawn = (command, args) => {
        require('node:assert/strict').equal(command, '/bin/sh');
        require('node:assert/strict').deepEqual(args, ['-c', 'exit 0']);
        return { onExit(callback) { process.nextTick(() => callback({ exitCode: 0, signal: 0 })); } };
      };
    `
    );
    await symlink(
      path.relative(path.join(modules, "@koed-labs"), api),
      path.join(modules, "@koed-labs/api")
    );
    await verifyNativePty({
      apiPackagePath: path.join(modules, "@koed-labs/api/package.json")
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects native command failures", async () => {
  await assert.rejects(
    verifyNativePty({
      load: () => ({
        spawn: () => ({
          onExit(callback) {
            Promise.resolve().then(() => callback({ exitCode: 1, signal: 0 }));
          }
        })
      })
    }),
    /smoke failed/
  );
});

test("kills a stalled native PTY within its finite timeout", async () => {
  let killed;
  await assert.rejects(
    verifyNativePty({
      timeoutMs: 5,
      load: () => ({
        spawn: () => ({
          onExit() {},
          kill(signal) {
            killed = signal;
          }
        })
      })
    }),
    /timed out/
  );
  assert.equal(killed, "SIGKILL");
});
