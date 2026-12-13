import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import electron from "electron";

const suites = {
  browser: [
    "project-workspace",
    "projects-default",
    "project-transfer",
    "conversation-cards",
    "collaboration-interactions",
    "managed-preview"
  ],
  v1: ["v1-ui", "onboarding", "acceleration-lifecycle"],
  account: ["account-menu"]
};
const suite = process.argv[2] ?? "browser";
if (!Object.hasOwn(suites, suite))
  throw new Error(`Unknown browser suite: ${suite}`);

for (const scene of suites[suite]) {
  const profile = mkdtempSync(join(tmpdir(), "koed-browser-validation-"));
  const script = fileURLToPath(
    new URL(`validate-${scene}.mjs`, import.meta.url)
  );
  try {
    const result = spawnSync(electron, [`--user-data-dir=${profile}`, script], {
      stdio: "inherit"
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  } finally {
    // Chromium holds files open on Windows until the Electron process exits.
    rmSync(profile, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200
    });
  }
}
