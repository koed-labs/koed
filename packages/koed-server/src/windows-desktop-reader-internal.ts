import { installedWindowsAddons } from "@koed-labs/shared/windows-installed";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import type { WindowsComponentTreeBinding } from "./windows-component-tree-internal.js";

interface DesktopReader extends WindowsComponentTreeBinding {
  readChild(parent: unknown, name: string, maximumBytes: number): Buffer;
  holdArchive(parent: unknown, name: string): void;
}

export function installedWindowsReader(resources?: string) {
  const addons = installedWindowsAddons();
  const archive = resolve(addons.resources, "app.asar");
  if (
    (resources !== undefined && resources !== addons.resources) ||
    import.meta.dirname !==
      resolve(archive, "node_modules/@koed-labs/server/dist")
  )
    throw new Error(
      "Windows bundle verification requires the installed Desktop."
    );
  const { version } = z
    .object({ version: z.string().min(1) })
    .parse(JSON.parse(readFileSync(resolve(archive, "package.json"), "utf8")));
  return {
    binding: addons.reader() as DesktopReader,
    manifestSha256: addons.manifestSha256,
    version
  };
}

export function readWindowsDesktopJournal(directory: string): string {
  return readWindowsComponentMetadata(
    resolve(directory, "desktop-bundle.json"),
    1024 * 1024
  );
}

export function readWindowsComponentMetadata(
  path: string,
  maximumBytes: number
): string {
  const { binding } = installedWindowsReader();
  const root = binding.openRoot(dirname(path));
  try {
    const name = basename(path);
    // Desktop generation journals contain references, not inline manifests.
    const limit =
      name === "generation.json"
        ? Math.min(maximumBytes, 1024 * 1024)
        : maximumBytes;
    return binding.readChild(root, name, limit).toString("utf8");
  } finally {
    binding.close(root);
  }
}

export async function withWindowsComponentArchive(
  path: string,
  operation: () => Promise<void>
): Promise<void> {
  const { binding } = installedWindowsReader();
  const root = binding.openRoot(dirname(path));
  try {
    binding.holdArchive(root, basename(path));
    await operation();
  } finally {
    binding.close(root);
  }
}
