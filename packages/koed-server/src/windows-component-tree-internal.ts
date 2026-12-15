// The caller establishes manifest provenance and selects a trusted binding
// appropriate to the tree (installed application or private component).
import type { ComponentManifest } from "./component-contract.js";
import { validateWindowsComponentPaths } from "./component-verification.js";

export interface WindowsComponentTreeBinding {
  openRoot(root: string): unknown;
  openChild(parent: unknown, name: string): unknown;
  listChildren(parent: unknown): readonly {
    name: string;
    shortName: string;
    directory: boolean;
  }[];
  hashChild(
    parent: unknown,
    name: string,
    maximumBytes: number
  ): {
    hash: Buffer;
    size: number;
  };
  close(session: unknown): void;
}

interface TreeLimits {
  file: number;
  total: number;
  files: number;
  directories: number;
  depth: number;
  entries: number;
  pathBytes: number;
}
const MAXIMUMS: TreeLimits = {
  file: 1024 * 1024 * 1024,
  total: 4 * 1024 * 1024 * 1024,
  files: 100000,
  directories: 100000,
  depth: 128,
  entries: 200000,
  pathBytes: 64 * 1024 * 1024
};

type Entry = ReturnType<WindowsComponentTreeBinding["listChildren"]>[number];
function listing(
  binding: WindowsComponentTreeBinding,
  session: unknown
): Entry[] {
  const entries = binding.listChildren(session);
  if (!Array.isArray(entries as unknown))
    throw new Error("Invalid directory listing.");
  const names = new Map<string, number>();
  entries.forEach((entry, index) => {
    if (
      !entry ||
      typeof entry.directory !== "boolean" ||
      typeof entry.shortName !== "string"
    )
      throw new Error("Invalid directory entry.");
    validateWindowsComponentPaths([entry.name]);
    if (entry.shortName) validateWindowsComponentPaths([entry.shortName]);
    for (const name of [entry.name, entry.shortName]) {
      if (!name) continue;
      const key = name.toUpperCase();
      const previous = names.get(key);
      if (previous !== undefined && previous !== index)
        throw new Error("Ambiguous component name or short alias.");
      names.set(key, index);
    }
  });
  return [...entries].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
}

/** Checks the inventory only. Does not authorize component installation or loading. */
export function verifyWindowsComponentTree(input: {
  binding: WindowsComponentTreeBinding;
  root: string;
  manifest: Pick<ComponentManifest, "files" | "target" | "requiredFiles">;
  limits?: Partial<TreeLimits>;
}): void {
  const { binding, root, manifest } = input;
  const limits = { ...MAXIMUMS, ...input.limits };
  for (const key of Object.keys(limits) as (keyof TreeLimits)[]) {
    const value = limits[key];
    if (
      !Object.hasOwn(MAXIMUMS, key) ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > MAXIMUMS[key]
    )
      throw new Error("Invalid verification limit.");
  }
  if (
    !manifest ||
    manifest.target?.platform !== "windows" ||
    manifest.target.architecture !== "x64" ||
    manifest.target.libc !== undefined ||
    !Array.isArray(manifest.files as unknown) ||
    !Array.isArray(manifest.requiredFiles as unknown) ||
    manifest.files.length > limits.files
  )
    throw new Error("Invalid Windows component inventory.");
  validateWindowsComponentPaths(manifest.files.map((file) => file?.path));
  validateWindowsComponentPaths(manifest.requiredFiles);
  const expected = new Map<string, string>();
  let expectedBytes = 0;
  for (const file of manifest.files) {
    if (
      !file ||
      typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    )
      throw new Error("Invalid component file hash.");
    expectedBytes += file.path.length;
    if (
      expectedBytes > limits.pathBytes ||
      file.path.split("/").length > limits.depth
    )
      throw new Error("Manifest path limit exceeded.");
    expected.set(file.path, file.sha256);
  }
  if (manifest.requiredFiles.some((path) => !expected.has(path)))
    throw new Error("Required component file missing from manifest.");
  const sessions: unknown[] = [];
  type Frame = {
    session: unknown;
    path: string;
    depth: number;
    entries: Entry[];
    index: number;
  };
  let primary: unknown,
    failed = false;
  try {
    const rootSession = binding.openRoot(root);
    sessions.push(rootSession);
    const pending: Frame[] = [
      {
        session: rootSession,
        path: "",
        depth: 0,
        entries: listing(binding, rootSession),
        index: 0
      }
    ];
    let files = 0,
      directories = 0,
      entries = pending[0]!.entries.length,
      total = 0,
      pathBytes = 0;
    if (entries > limits.entries) throw new Error("Entry limit exceeded.");
    while (pending.length) {
      const current = pending[pending.length - 1]!;
      if (current.index === current.entries.length) {
        if (
          JSON.stringify(listing(binding, current.session)) !==
          JSON.stringify(current.entries)
        )
          throw new Error("Directory changed during verification.");
        binding.close(current.session);
        sessions.pop();
        pending.pop();
        continue;
      }
      const entry = current.entries[current.index++]!;
      const path = current.path ? `${current.path}/${entry.name}` : entry.name;
      pathBytes += path.length;
      if (pathBytes > limits.pathBytes || current.depth + 1 > limits.depth)
        throw new Error("Path limit exceeded.");
      if (entry.directory) {
        if (++directories > limits.directories)
          throw new Error("Directory limit exceeded.");
        const session = binding.openChild(current.session, entry.name);
        sessions.push(session);
        const children = listing(binding, session);
        entries += children.length;
        if (entries > limits.entries) throw new Error("Entry limit exceeded.");
        pending.push({
          session,
          path,
          depth: current.depth + 1,
          entries: children,
          index: 0
        });
      } else {
        if (++files > limits.files || !expected.has(path))
          throw new Error("Unexpected or excessive component file.");
        const value = binding.hashChild(
          current.session,
          entry.name,
          limits.file
        );
        if (
          !value ||
          !Buffer.isBuffer(value.hash) ||
          value.hash.length !== 32 ||
          !Number.isSafeInteger(value.size) ||
          value.size < 0 ||
          value.size > limits.file
        )
          throw new Error("Invalid file verification result.");
        total += value.size;
        if (
          total > limits.total ||
          value.hash.toString("hex") !== expected.get(path)
        )
          throw new Error("Component file hash or size mismatch.");
        expected.delete(path);
      }
    }
    if (expected.size) throw new Error("Expected component file missing.");
  } catch (error) {
    primary = error;
    failed = true;
  }
  const errors: unknown[] = [];
  for (const session of sessions.reverse()) {
    try {
      binding.close(session);
    } catch (error) {
      errors.push(error);
    }
  }
  if (failed && errors.length)
    throw new AggregateError(
      [primary, ...errors],
      "Verification and cleanup failed."
    );
  if (failed) throw primary;
  if (errors.length)
    throw new AggregateError(errors, "Verification cleanup failed.");
}
