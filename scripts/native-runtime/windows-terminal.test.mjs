import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

test(
  "a Windows shell can exit with its final output and release the terminal host",
  { skip: process.platform !== "win32" },
  () => {
    // Run outside the test runner: a leaked output worker would otherwise
    // keep the entire suite alive even after the terminal emitted onExit.
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
          const { join } = require("node:path");
          const { spawn } = require("node-pty");
          const system = process.env.SystemRoot;
          const terminal = spawn(join(system, "System32", "cmd.exe"),
            ["/d", "/q", "/c", "echo koed-terminal-ready&exit /b 7"],
            { env: { SystemRoot: system }, cols: 80, rows: 25, useConptyDll: true });
          let output = "";
          terminal.onData(data => { output += data; });
          terminal.onExit(({exitCode}) => {
            console.log(JSON.stringify({exitCode, ready: output.includes("koed-terminal-ready")}));
          });
        `
      ],
      {
        cwd: resolve(import.meta.dirname, "../../apps/api"),
        encoding: "utf8",
        windowsHide: true,
        timeout: 20_000
      }
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { exitCode: 7, ready: true });
  }
);

test(
  "stopping an interactive Windows terminal releases its host",
  { skip: process.platform !== "win32" },
  () => {
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
          const { join } = require("node:path");
          const { spawn } = require("node-pty");
          const system = process.env.SystemRoot;
          const terminal = spawn(join(system, "System32", "cmd.exe"),
            ["/d", "/q"], { env: { SystemRoot: system }, useConptyDll: true });
          let output = "";
          let stopped = false;
          terminal.onData(data => {
            output += data;
            if (!stopped && output.includes("koed-terminal-ready")) {
              stopped = true;
              terminal.kill();
            }
          });
          terminal.onExit(() => console.log(JSON.stringify({ stopped })));
          terminal.write("echo koed-terminal-ready\\r");
        `
      ],
      {
        cwd: resolve(import.meta.dirname, "../../apps/api"),
        encoding: "utf8",
        windowsHide: true,
        timeout: 20_000
      }
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { stopped: true });
  }
);
