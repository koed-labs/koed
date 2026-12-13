import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { EncryptedStateTransactionDeps } from "./encrypted-state-transaction-core.js";
import { registeredWindowsState } from "./windows-file-state-provider-internal.js";
import {
  createPdsSecretDomain,
  MAX_PDS_SECRET_STORE_BYTES
} from "./pds-secret-store-domain-internal.js";

const FILENAME_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;

export interface PdsApplicationSecretStorePaths {
  storePath: string;
  keyPath: string;
}

export interface PdsApplicationSecretStoreOptions {
  rootPath: string;
  storeDirectory?: string;
  storeFilename?: string;
  keyFilename?: string;
  dependencies?: EncryptedStateTransactionDeps;
}

export interface PdsApplicationSecretStore {
  get(reference: string): string | null;
  put(reference: string, value: string): void;
  delete(reference: string): void;
}

const validFilename = (value: string): boolean => FILENAME_PATTERN.test(value);

const currentUserId = (): number | null =>
  typeof process.getuid === "function" ? process.getuid() : null;

const assertSupportedPlatform = (): void => {
  if (process.platform === "win32") {
    throw new Error(
      "PDS secret store requires a POSIX filesystem with owner-only permissions."
    );
  }
};

const assertPrivatePathAncestry = (path: string): void => {
  let current = dirname(resolve(path));
  for (;;) {
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(current);
        if (parent === current) return;
        current = parent;
        continue;
      }
      throw new Error("PDS secret store path is unsafe.", { cause: error });
    }
    if (stat.isSymbolicLink()) {
      const uid = currentUserId();
      if (uid === null || stat.uid !== 0) {
        throw new Error("PDS secret store path is unsafe.");
      }
      try {
        const target = realpathSync(current);
        const targetStat = lstatSync(target);
        if (!targetStat.isDirectory()) {
          throw new Error();
        }
        current = target;
      } catch (error) {
        throw new Error("PDS secret store path is unsafe.", { cause: error });
      }
      continue;
    }
    const uid = currentUserId();
    if (
      !stat.isDirectory() ||
      (uid !== null && stat.uid !== uid && stat.uid !== 0)
    ) {
      throw new Error("PDS secret store path is unsafe.");
    }
    const writableByOtherUsers = stat.mode & 0o022;
    const sticky = stat.mode & 0o1000;
    // Sticky directories (including POSIX /tmp at 1777) protect entries
    // owned by this user from removal or replacement by other users.
    if (writableByOtherUsers !== 0 && sticky === 0) {
      throw new Error("PDS secret store path is unsafe.");
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
};

const assertPrivateDirectory = (path: string): void => {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch {
    throw new Error("PDS secret store directory is unsafe.");
  }
  assertPrivatePathAncestry(path);
  const stat = lstatSync(path);
  const uid = currentUserId();
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (uid !== null && stat.uid !== uid)
  ) {
    throw new Error("PDS secret store directory is unsafe.");
  }
};

const assertPrivateFile = (
  path: string,
  maximumBytes = MAX_PDS_SECRET_STORE_BYTES
): void => {
  try {
    assertPrivatePathAncestry(dirname(path));
    const stat = lstatSync(path);
    const uid = currentUserId();
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0 ||
      (uid !== null && stat.uid !== uid)
    ) {
      throw new Error("PDS secret store file is unsafe.");
    }
    if (stat.size > maximumBytes) {
      throw new Error("PDS secret store file is too large.");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "PDS secret store file is unsafe." ||
        error.message === "PDS secret store path is unsafe.")
    ) {
      throw new Error("PDS secret store file is unsafe.", { cause: error });
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};

const assertSafePaths = (paths: PdsApplicationSecretStorePaths): void => {
  assertSupportedPlatform();
  assertPrivateDirectory(dirname(paths.storePath));
  assertPrivateDirectory(dirname(paths.keyPath));
  assertPrivateFile(paths.storePath, MAX_PDS_SECRET_STORE_BYTES);
  assertPrivateFile(paths.keyPath, 256);
  assertPrivateFile(`${paths.storePath}.lock`, 1_024);
};

const safePath = (
  rootPath: string,
  directory: string,
  filename: string
): string => {
  if (!validFilename(filename) || directory.includes("\0")) {
    throw new Error("PDS secret store path is invalid.");
  }
  const root = resolve(rootPath);
  const path = resolve(root, directory, filename);
  const pathRelativeToRoot = relative(root, path);
  if (
    pathRelativeToRoot.startsWith("..") ||
    resolve(root, pathRelativeToRoot) !== path
  ) {
    throw new Error("PDS secret store path is invalid.");
  }
  return path;
};

export const pdsApplicationSecretStorePaths = (
  input: Pick<
    PdsApplicationSecretStoreOptions,
    "rootPath" | "storeDirectory" | "storeFilename" | "keyFilename"
  >
): PdsApplicationSecretStorePaths => {
  const directory = input.storeDirectory ?? "secrets";
  const storeFilename = input.storeFilename ?? "pds-secrets.json";
  const keyFilename = input.keyFilename ?? "pds-secret-store.key";
  if (directory !== "." && !validFilename(directory)) {
    throw new Error("PDS secret store directory is invalid.");
  }
  if (storeFilename === keyFilename) {
    throw new Error("PDS secret store paths must be distinct.");
  }
  return {
    storePath: safePath(input.rootPath, directory, storeFilename),
    keyPath: safePath(input.rootPath, directory, keyFilename)
  };
};

export const createPdsApplicationSecretStore = (
  input: PdsApplicationSecretStoreOptions
): PdsApplicationSecretStore => {
  const paths = pdsApplicationSecretStorePaths(input);
  const backend =
    process.platform === "win32"
      ? registeredWindowsState(resolve(input.rootPath), paths)
      : undefined;
  return createPdsSecretDomain({
    storePath: paths.storePath,
    keyPath: paths.keyPath,
    dependencies: input.dependencies,
    backend,
    guard: () => {
      // The Windows session verifies the held home and files on every open.
      if (!backend) assertSafePaths(paths);
    }
  });
};
