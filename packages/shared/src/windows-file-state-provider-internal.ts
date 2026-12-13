import { win32 } from "node:path";
import {
  resolveEncryptedStateTransactionDeps,
  waitForEncryptedStateLock
} from "./encrypted-state-transaction-core.js";
import type { WindowsFileStateProvider } from "./windows-file-state-backend-internal.js";
import { createWindowsFileStateBackend } from "./windows-file-state-backend-internal.js";

type Directory = "secrets" | "config";
type Identity = { volumeGuid: string; fileId: string };
interface ProofBinding {
  desktop: string;
  dpapi: { protect(data: Buffer): Buffer; unprotect(data: Buffer): Buffer };
  check(): boolean;
}

// Process-local registration belongs to the native bootstrap, not renderer
// input or configuration. Only an already-held, preprovisioned home is valid.
const homes = new Map<
  string,
  {
    files: WindowsStateFiles;
    lease: object;
    identity: Identity;
    runtime: boolean;
    proof?: ProofBinding;
  }
>();

export function registerWindowsStateHome(
  files: WindowsStateFiles,
  path: string,
  lease: object,
  runtime: boolean,
  proof?: ProofBinding
) {
  if (process.platform !== "win32" || homes.has(path))
    throw new Error("Windows state home registration unavailable.");
  const registration = {
    files,
    lease,
    identity: files.heldIdentity(lease),
    runtime,
    proof
  };
  homes.set(path, registration);
  return () => {
    if (homes.get(path) === registration) homes.delete(path);
  };
}

// initdb needs a filename, not the password on its command line. Only a
// registered runtime home may create this short-lived, delete-on-close file.
export function windowsInitdbPasswordFile(home: string) {
  const entry = homes.get(home);
  if (!entry?.runtime || typeof entry.files.withInitdbPassword !== "function")
    return undefined;
  return <T>(password: string, run: (path: string) => T): T => {
    if (homes.get(home) !== entry || !password || /[\0\r\n]/.test(password))
      throw new Error("Invalid database initialization request.");
    const bytes = Buffer.from(password + "\n");
    try {
      return entry.files.withInitdbPassword(entry.lease, bytes, (name) => {
        if (!/^initdb-[a-f0-9]{32}$/.test(name))
          throw new Error("Invalid database initialization filename.");
        return run(win32.join(home, name));
      });
    } finally {
      bytes.fill(0);
    }
  };
}

export function assertWindowsAntigravityProfile(
  home: string,
  selected: boolean
) {
  const entry = homes.get(home);
  if (
    !entry?.runtime ||
    !entry.proof?.check() ||
    entry.files.checkAntigravityProfile?.(entry.lease, selected) !== true
  )
    throw new Error("Antigravity requires a verified private Windows profile.");
}

export function readWindowsRuntimeRegistration(home: string) {
  const entry = homes.get(home);
  if (!entry?.runtime || !entry.files.readRuntimeRegistration)
    throw new Error("Windows runtime profile unavailable.");
  const bytes = entry.files.readRuntimeRegistration(entry.lease);
  if (bytes === null)
    throw Object.assign(new Error("Runtime registration not found."), {
      code: "ENOENT"
    });
  try {
    return bytes.toString("utf8");
  } finally {
    bytes.fill(0);
  }
}

export function registeredWindowsState(
  path: string,
  paths: { storePath: string; keyPath: string }
) {
  const entry = homes.get(path);
  if (!entry) return undefined;
  const { files, lease, identity } = entry;
  const provider = createWindowsFileStateProvider(
    files,
    { path, identity },
    paths
  );
  return createWindowsFileStateBackend({
    open(mode) {
      if (homes.get(path) !== entry)
        throw new Error("Windows state home is closed.");
      const current = files.heldIdentity(lease);
      if (
        current.volumeGuid !== identity.volumeGuid ||
        current.fileId !== identity.fileId
      )
        throw new Error("Windows state home changed.");
      return provider.open(mode);
    }
  });
}

export interface WindowsStateFiles {
  checkAntigravityProfile?(home: object, selected: boolean): boolean;
  readRuntimeRegistration?(home: object): Buffer | null;
  withInitdbPassword<T>(
    root: object,
    bytes: Buffer,
    run: (name: string) => T
  ): T;
  openRoot(path: string): object;
  heldIdentity(root: object): Identity;
  openLock(root: object): boolean;
  probeChildAbsent(parent: object, name: Directory): boolean;
  openStateDirectory(parent: object, name: Directory): object;
  createStateDirectory(parent: object, name: Directory): object;
  read(session: object, name: string): Buffer | null;
  create(session: object, name: string, bytes: Buffer): void;
  replace(session: object, name: string, bytes: Buffer): void;
  close(session: object): void;
}

const layouts = [
  [".", "v1-state.json", ".", "v1-state.key"],
  [
    ".",
    "managed-conversation-drafts.json",
    ".",
    "managed-conversation-drafts.key"
  ],
  ["secrets", "pds-secrets.json", "secrets", "pds-secret-store.key"],
  ["secrets", "upstream-credentials.json", "config", "local-secret-store.key"]
] as const;

function lockHome(files: WindowsStateFiles, root: object, expected: Identity) {
  const current = files.heldIdentity(root);
  if (
    current.volumeGuid !== expected.volumeGuid ||
    current.fileId !== expected.fileId
  )
    throw new Error("Windows state home changed.");
  const deps = resolveEncryptedStateTransactionDeps();
  const start = deps.lockNowMs();
  for (let attempt = 0; ; attempt++) {
    const acquired = files.openLock(root);
    if (acquired === true) return;
    if (acquired !== false) throw new Error("Invalid Windows state lock.");
    waitForEncryptedStateLock(deps, start, attempt);
  }
}

// Service configuration is a single JSON file, not an encrypted state/key
// pair. Keep the home lock across reading, generating and committing it.
export function withWindowsLocalServiceSecrets<T>(
  home: string,
  path: string,
  update: (text: string | null) => { result: T; write?: string }
): T {
  const name = "local-service-secrets.json";
  if (path !== win32.join(home, "config", name))
    throw new Error("Windows service configuration home unavailable.");
  return withPrivateFile(home, name, true, update);
}

export function windowsIdentityFiles(home: string) {
  const entry = homes.get(home);
  const proof = entry?.proof;
  if (!entry?.runtime || !proof) return undefined;
  const validate = () => {
    if (homes.get(home) !== entry || !proof.check())
      throw new Error("Windows device profile unavailable.");
  };
  return {
    state(write?: string) {
      validate();
      return withPrivateFile(
        home,
        "device-identity.json",
        true,
        (previous) => ({
          result: previous,
          write
        })
      );
    },
    proofs<T>(
      update: (previous: string | null) => { result: T; write?: string }
    ) {
      validate();
      return withPrivateFile(
        proof.desktop,
        "device-proof.dpapi",
        false,
        (encoded) => {
          const encrypted =
            encoded === null ? null : Buffer.from(encoded, "base64");
          if (encrypted && encrypted.toString("base64") !== encoded)
            throw new Error("Invalid Windows device proof encoding.");
          const clear =
            encrypted === null ? null : proof.dpapi.unprotect(encrypted);
          try {
            const { result, write } = update(clear?.toString("utf8") ?? null);
            if (write === undefined) return { result };
            const bytes = Buffer.from(write);
            try {
              return {
                result,
                write: proof.dpapi.protect(bytes).toString("base64")
              };
            } finally {
              bytes.fill(0);
            }
          } finally {
            clear?.fill(0);
          }
        }
      );
    }
  };
}

function withPrivateFile<T>(
  home: string,
  name: string,
  runtime: boolean,
  update: (text: string | null) => { result: T; write?: string }
): T {
  const entry = homes.get(home);
  if (!entry || entry.runtime !== runtime)
    throw new Error("Windows private profile unavailable.");
  const { files, identity } = entry;
  const root = files.openRoot(home);
  try {
    lockHome(files, root, identity);
    const config = runtime ? files.openStateDirectory(root, "config") : root;
    try {
      const previous = files.read(config, name);
      try {
        const { result, write } = update(previous?.toString("utf8") ?? null);
        if (write !== undefined) {
          const bytes = Buffer.from(write);
          try {
            if (previous === null) files.create(config, name, bytes);
            else files.replace(config, name, bytes);
          } finally {
            bytes.fill(0);
          }
        }
        return result;
      } finally {
        previous?.fill(0);
      }
    } finally {
      if (config !== root) files.close(config);
    }
  } finally {
    files.close(root);
  }
}

/**
 * The caller holds a verified home lease and provisions state.lock at home
 * creation. Never adopt a replacement directory or create a lock on a read.
 * Both children share the same short-lived home lock, including when the
 * credential key is under config and its encrypted state is under secrets.
 */
export function createWindowsFileStateProvider(
  files: WindowsStateFiles,
  home: { path: string; identity: Identity },
  paths: { storePath: string; keyPath: string }
): WindowsFileStateProvider {
  const rootPath = home.path;
  const { volumeGuid, fileId } = home.identity;
  if (
    !/^[A-Za-z]:\\./.test(rootPath) ||
    win32.normalize(rootPath) !== rootPath ||
    !volumeGuid ||
    !fileId
  )
    throw new Error("Invalid Windows state home.");
  const layout = layouts.find(
    ([dir, store, keyDir, key]) =>
      win32.join(rootPath, dir, store) === paths.storePath &&
      win32.join(rootPath, keyDir, key) === paths.keyPath
  );
  if (!layout) throw new Error("Unsupported Windows state file pair.");
  const [storeDirectory, store, keyDirectory, key] = layout;
  return {
    open(mode) {
      const root = files.openRoot(rootPath);
      const children = new Map<Directory, object | null>();
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        const errors: unknown[] = [];
        for (const handle of [...children.values(), root]) {
          if (handle === null) continue;
          try {
            files.close(handle);
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length)
          throw new AggregateError(
            errors,
            "Windows file-state cleanup failed."
          );
      };
      try {
        lockHome(files, root, home.identity);
        const directory = (role: "store" | "key", create: boolean) => {
          if (closed) throw new Error("Windows state transaction is closed.");
          const name = role === "store" ? storeDirectory : keyDirectory;
          if (name === ".") return root;
          let child = children.get(name);
          if (child === undefined) {
            child = files.probeChildAbsent(root, name)
              ? null
              : files.openStateDirectory(root, name);
            children.set(name, child);
          }
          if (child === null && create) {
            child = files.createStateDirectory(root, name);
            children.set(name, child);
          }
          return child;
        };
        const writable = (role: "store" | "key") => {
          if (
            mode !== "mutation" &&
            !(mode === "standalone-key" && role === "key")
          )
            throw new Error("Windows state transaction is read-only.");
          const handle = directory(role, true);
          if (!handle) throw new Error("Windows state directory unavailable.");
          return handle;
        };
        return {
          read(role) {
            const handle = directory(role, false);
            return handle === null
              ? null
              : files.read(handle, role === "store" ? store : key);
          },
          prepareKeyDirectory() {
            writable("key");
          },
          create(role, bytes) {
            files.create(writable(role), role === "store" ? store : key, bytes);
          },
          replace(role, bytes) {
            if (role !== "store")
              throw new Error("Cannot replace an existing state key.");
            files.replace(writable(role), store, bytes);
          },
          close
        };
      } catch (error) {
        try {
          close();
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            "Windows state open and cleanup failed.",
            { cause: cleanup }
          );
        }
        throw error;
      }
    }
  };
}
