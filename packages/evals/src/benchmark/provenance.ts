import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export function hashValue(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)])
    );
  }
  return value;
}

export async function hashFile(file: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

export async function repositoryProvenance(root: string): Promise<{
  repository_commit: string;
  source_fingerprint: string;
  execution_fingerprint: string;
}> {
  const { stdout: commit } = await execute("git", ["rev-parse", "HEAD"], {
    cwd: root
  });
  const { stdout: entries } = await execute(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 }
  );
  const hash = createHash("sha256");
  for (const file of [...new Set(entries.split("\0").filter(Boolean))].sort()) {
    hash.update(file).update("\0");
    try {
      const absolute = path.join(root, file);
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink()) {
        hash.update("<symlink>").update(await readlink(absolute));
      } else if (stat.isDirectory()) {
        const nested = await repositoryProvenance(absolute);
        hash
          .update("<gitlink>")
          .update(nested.repository_commit)
          .update(nested.source_fingerprint);
      } else {
        hash.update(await readFile(absolute));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hash.update("<deleted>");
    }
    hash.update("\0");
  }
  const build = createHash("sha256");
  async function buildFiles(directory: string): Promise<void> {
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, child.name);
      if (child.isDirectory()) await buildFiles(file);
      else if (child.isFile() && !child.name.endsWith(".tsbuildinfo"))
        build
          .update(path.relative(root, file))
          .update("\0")
          .update(await readFile(file))
          .update("\0");
      else if (child.isSymbolicLink())
        throw new Error(
          "Build provenance does not permit symlinked output files"
        );
    }
  }
  for (const workspace of ["packages", "apps"]) {
    let entries;
    try {
      entries = await readdir(path.join(root, workspace), {
        withFileTypes: true
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)))
      if (entry.isDirectory())
        await buildFiles(path.join(root, workspace, entry.name, "dist"));
  }
  return {
    repository_commit: commit.trim(),
    source_fingerprint: hash.digest("hex"),
    execution_fingerprint: build.digest("hex")
  };
}
