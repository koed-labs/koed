import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { pathToFileURL } from "node:url";

export async function verifyNativePty({
  apiPackagePath = "/opt/koed/evals/node_modules/@koed-labs/api/package.json",
  load = createRequire(realpathSync(apiPackagePath)),
  timeoutMs = 5000
} = {}) {
  const pty = load("node-pty");
  await new Promise((resolve, reject) => {
    const child = pty.spawn("/bin/sh", ["-c", "exit 0"], {
      name: "xterm",
      cols: 80,
      rows: 24,
      cwd: "/tmp",
      env: { PATH: "/usr/bin:/bin" }
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch (error) {
        reject(
          new Error("Deployed native PTY smoke cleanup failed", {
            cause: error
          })
        );
        return;
      }
      reject(new Error("Deployed native PTY smoke timed out"));
    }, timeoutMs);
    child.onExit(({ exitCode, signal }) => {
      clearTimeout(timer);
      if (exitCode !== 0 || signal)
        reject(
          new Error(`Deployed native PTY smoke failed: ${exitCode}/${signal}`)
        );
      else resolve();
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await verifyNativePty();
