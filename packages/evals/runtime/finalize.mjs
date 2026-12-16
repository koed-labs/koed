import { createHash } from "node:crypto";
import {
  readdir,
  readFile,
  readlink,
  realpath,
  lstat,
  unlink,
  symlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
export async function normalizeDeploymentSelfReferences(root = "/opt/koed") {
  for (const [role, source] of [
    ["evals", "packages/evals"],
    ["embedding-service", "apps/embedding-service"]
  ]) {
    const relative = `node_modules/.pnpm/node_modules/@koed-labs/${role}`;
    const file = path.join(root, role, relative);
    let stat;
    try {
      stat = await lstat(file);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isSymbolicLink())
      throw new Error("Expected deployment self-reference symlink");
    const target = await readlink(file);
    if (
      path.resolve(path.dirname(path.join("/out", role, relative)), target) !==
      path.join("/workspace", source)
    )
      throw new Error("Unexpected deployment self-reference target");
    // pnpm legacy deploy retains this one backlink to the source package itself.
    await unlink(file);
    await symlink(
      path.relative(path.dirname(file), path.join(root, role)),
      file
    );
  }
}
export async function finalize({
  root = "/opt/koed",
  binaryDirectory = "/usr/local/bin"
} = {}) {
  root = path.resolve(root);
  await normalizeDeploymentSelfReferences(root);
  const entries = [];
  async function walk(directory) {
    for (const entry of (
      await readdir(directory, { withFileTypes: true })
    ).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile())
        entries.push({
          path: file,
          sha256: createHash("sha256")
            .update(await readFile(file))
            .digest("hex")
        });
      else if (entry.isSymbolicLink()) {
        const target = await readlink(file);
        if (
          !path
            .resolve(path.dirname(file), target)
            .startsWith(`${root}${path.sep}`) ||
          !(await realpath(file)).startsWith(`${root}${path.sep}`)
        )
          throw new Error(
            `Runtime dependency escapes deployed closure: ${file} -> ${target}`
          );
        entries.push({ path: file, link: target });
      } else throw new Error("Unsupported runtime file");
    }
  }
  await walk(root);
  for (const name of [
    "codex",
    "codex-code-mode-host",
    "claude",
    "bwrap",
    "llama-tokenize",
    "llama-server"
  ]) {
    const file = path.join(binaryDirectory, name);
    entries.push({
      path: file,
      sha256: createHash("sha256")
        .update(await readFile(file))
        .digest("hex")
    });
  }
  await writeFile(
    path.join(root, "runtime-files.json"),
    JSON.stringify(entries) + "\n",
    { mode: 0o444 }
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await finalize();
