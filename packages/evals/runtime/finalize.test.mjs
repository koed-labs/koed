import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  symlink,
  realpath,
  rm,
  readlink,
  readFile,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { finalize, normalizeDeploymentSelfReferences } from "./finalize.mjs";
test("final runtime attestation hashes every deployed native executable", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "koed-runtime-files-")
  );
  try {
    const root = path.join(directory, "runtime");
    const binaryDirectory = path.join(directory, "bin");
    await mkdir(root);
    await mkdir(binaryDirectory);
    await mkdir(path.join(root, "dependency"));
    await writeFile(path.join(root, "dependency", "entry.js"), "public module");
    const link = path.join(root, "app", "node_modules", "internal");
    await mkdir(path.dirname(link), { recursive: true });
    await symlink("../../dependency", link);
    const names = [
      "codex",
      "codex-code-mode-host",
      "claude",
      "bwrap",
      "llama-tokenize",
      "llama-server"
    ];
    for (const name of names)
      await writeFile(
        path.join(binaryDirectory, name),
        `public fixture: ${name}`
      );
    await finalize({ root, binaryDirectory });
    const entries = JSON.parse(
      await readFile(path.join(root, "runtime-files.json"), "utf8")
    );
    assert.deepEqual(
      entries.filter((entry) => path.dirname(entry.path) === binaryDirectory),
      names.map((name) => ({
        path: path.join(binaryDirectory, name),
        sha256: createHash("sha256")
          .update(`public fixture: ${name}`)
          .digest("hex")
      }))
    );
    assert.deepEqual(
      entries.find((entry) => entry.path === link),
      {
        path: link,
        link: "../../dependency"
      }
    );
    const outside = path.join(directory, "outside");
    await writeFile(outside, "outside the deployment");
    await symlink(outside, path.join(root, "escape"));
    await assert.rejects(
      finalize({ root, binaryDirectory }),
      /escapes deployed closure/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test("deployed package self-references resolve within the relocated production closure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-deploy-self-"));
  try {
    const file = path.join(
      root,
      "evals/node_modules/.pnpm/node_modules/@koed-labs/evals"
    );
    await mkdir(path.dirname(file), { recursive: true });
    await symlink("../../../../../../workspace/packages/evals", file);
    await normalizeDeploymentSelfReferences(root);
    assert.equal(await realpath(file), path.join(root, "evals"));
    assert.equal(await readlink(file), "../../../..");
  } finally {
    await rm(root, { recursive: true });
  }
});
test("an unexpected external deployment link is never normalized into trust", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-deploy-external-"));
  try {
    const file = path.join(
      root,
      "evals/node_modules/.pnpm/node_modules/@koed-labs/evals"
    );
    await mkdir(path.dirname(file), { recursive: true });
    await symlink("/private/authority", file);
    await assert.rejects(
      normalizeDeploymentSelfReferences(root),
      /Unexpected deployment/
    );
    assert.equal(await readlink(file), "/private/authority");
  } finally {
    await rm(root, { recursive: true });
  }
});
