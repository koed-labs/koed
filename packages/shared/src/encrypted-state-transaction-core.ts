import { execFileSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync
} from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname } from "node:path";

/** Internal custody domains. This module is deliberately not re-exported publicly. */
export type EncryptedStateDomain =
  | "upstream_credential"
  | "desktop_credential"
  | "local_edge_client_credential"
  | "pending_team_send"
  | "action_grant"
  | "pds_secret";

export interface EncryptedStateEnvelope {
  algorithm: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
  createdAt: string;
  updatedAt: string;
}

export interface EncryptedStateTransactionDeps {
  existsSync?: typeof existsSync;
  readFileSync?: typeof readFileSync;
  writeFileSync?: typeof writeFileSync;
  renameSync?: typeof renameSync;
  readFileNoFollow?: (path: string) => string;
  randomBytes?: typeof randomBytes;
  now?: () => Date;
  lockNowMs?: () => number;
  isProcessAlive?: (pid: number) => boolean;
  processStartTime?: (pid: number) => string | null;
  sleepSync?: (milliseconds: number) => void;
  lockTimeoutMs?: number;
  staleLockMs?: number;
  beforeStoreCommit?: () => void;
}

export type ResolvedEncryptedStateTransactionDeps =
  Required<EncryptedStateTransactionDeps>;

export interface EncryptedStateMutationResult<Result> {
  result: Result;
  changed: boolean;
}

/** Internal synchronous storage contract. Backend errors must not contain secrets. */
export interface EncryptedStateStorageSession {
  storeExists(): boolean;
  keyExists(): boolean;
  readStore(): string;
  readKeyMaterial(): string;
  prepareKeyDirectory(): void;
  writeInitialKey(contents: string, uniqueToken: string): void;
  commitStore(contents: string): void;
  close(): void;
}

/**
 * A mutation session owns its lock and storage authority until close.
 * Standalone key creation retains the POSIX implementation's existing unlocked
 * behavior; callers needing serialized key creation must use a mutation.
 * An open failure must release any partially acquired resources.
 */
export interface EncryptedStateStorageBackend {
  open(
    mode: "read" | "standalone-read" | "standalone-key" | "mutation"
  ): EncryptedStateStorageSession;
}

export const closeEncryptedStateSession = (
  session: Pick<EncryptedStateStorageSession, "close">,
  primary?: { error: unknown }
): void => {
  try {
    session.close();
  } catch (cleanupError) {
    if (primary) {
      throw new AggregateError(
        [primary.error, cleanupError],
        "Encrypted-state operation and cleanup failed.",
        { cause: cleanupError }
      );
    }
    throw cleanupError;
  }
};

interface CoreOptions<State, ParseOptions> {
  storePath: string;
  keyPath: string;
  keySalt: string;
  createEmpty: (now: string) => State;
  parse: (raw: unknown, options?: ParseOptions) => State;
  serialize?: (state: State) => string;
  deps?: EncryptedStateTransactionDeps;
  backend?: EncryptedStateStorageBackend;
}

interface StoreLockMetadata {
  version: 1 | 2;
  ownerToken: string;
  pid: number;
  createdAtEpochMs: number;
  ownerStartTime?: string;
}

interface StoreLock {
  path: string;
  ownerToken: string;
}

interface LockSnapshot {
  contents: string | null;
  dev: number;
  ino: number;
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

const defaultLockTimeoutMs = 5_000;
const defaultStaleLockMs = 30_000;
const maximumLockTimeoutMs = 30_000;
const maximumStaleLockMs = 10 * 60_000;
const lockTokenPattern = /^[A-Za-z0-9_-]{43}$/;

const sleepSync = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

export const resolveEncryptedStateTransactionDeps = (
  deps: EncryptedStateTransactionDeps = {}
): ResolvedEncryptedStateTransactionDeps => {
  const lockTimeoutMs = deps.lockTimeoutMs ?? defaultLockTimeoutMs;
  const staleLockMs = deps.staleLockMs ?? defaultStaleLockMs;
  if (
    !Number.isFinite(lockTimeoutMs) ||
    lockTimeoutMs < 0 ||
    lockTimeoutMs > maximumLockTimeoutMs ||
    !Number.isFinite(staleLockMs) ||
    staleLockMs < 1_000 ||
    staleLockMs > maximumStaleLockMs
  ) {
    throw new Error("Local secret store lock bounds are invalid.");
  }
  return {
    existsSync: deps.existsSync ?? existsSync,
    readFileSync: deps.readFileSync ?? readFileSync,
    writeFileSync: deps.writeFileSync ?? writeFileSync,
    renameSync: deps.renameSync ?? renameSync,
    readFileNoFollow:
      deps.readFileNoFollow ?? ((path) => readFileNoFollow(path)),
    randomBytes: deps.randomBytes ?? randomBytes,
    now: deps.now ?? (() => new Date()),
    lockNowMs: deps.lockNowMs ?? Date.now,
    isProcessAlive:
      deps.isProcessAlive ??
      ((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return errorCode(error) === "EPERM";
        }
      }),
    processStartTime: deps.processStartTime ?? defaultProcessStartTime,
    sleepSync: deps.sleepSync ?? sleepSync,
    lockTimeoutMs,
    staleLockMs,
    beforeStoreCommit: deps.beforeStoreCommit ?? (() => undefined)
  };
};

const errorCode = (error: unknown): string | null =>
  error && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;

const defaultProcessStartTime = (pid: number): string | null => {
  if (process.platform === "win32") return null;
  try {
    return (
      execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim() || null
    );
  } catch {
    return null;
  }
};

const readFileNoFollow = (path: string): string => {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    );
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) throw new Error("Local secret store is malformed.");
    return String(readFileSync(descriptor, "utf8"));
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
};

const syncDirectory = (path: string): void => {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, "r");
    fsyncSync(descriptor);
  } catch (error) {
    if (
      !["EACCES", "EBADF", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"].includes(
        errorCode(error) ?? ""
      )
    ) {
      throw error;
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
};

const unlinkIfPresent = (path: string): void => {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
};

const atomicWriteFile = (
  targetPath: string,
  contents: string,
  uniqueToken: string,
  deps: ResolvedEncryptedStateTransactionDeps
): void => {
  const parentPath = dirname(targetPath);
  mkdirSync(parentPath, { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${process.pid}.${uniqueToken}.tmp`;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(tempPath, "wx", 0o600);
    deps.writeFileSync(descriptor, contents, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    deps.renameSync(tempPath, targetPath);
    syncDirectory(parentPath);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    unlinkIfPresent(tempPath);
  }
};

const parseLockMetadata = (
  contents: string | null
): StoreLockMetadata | null => {
  if (contents === null) return null;
  try {
    const candidate = JSON.parse(contents) as Record<string, unknown>;
    const version = candidate.version;
    const validShape =
      version === 1
        ? Object.keys(candidate).length === 4
        : version === 2 &&
          Object.keys(candidate).length === 5 &&
          typeof candidate.ownerStartTime === "string";
    if (
      !candidate ||
      Array.isArray(candidate) ||
      !validShape ||
      (version !== 1 && version !== 2) ||
      typeof candidate.ownerToken !== "string" ||
      !lockTokenPattern.test(candidate.ownerToken) ||
      !Number.isInteger(candidate.pid) ||
      (candidate.pid as number) <= 0 ||
      !Number.isSafeInteger(candidate.createdAtEpochMs) ||
      (candidate.createdAtEpochMs as number) < 0
    ) {
      return null;
    }
    return candidate as unknown as StoreLockMetadata;
  } catch {
    return null;
  }
};

const readLockSnapshot = (path: string): LockSnapshot | null => {
  try {
    const stats = lstatSync(path);
    let contents: string | null = null;
    if (stats.isFile() && stats.size <= 1_024) {
      try {
        contents = readFileNoFollow(path);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
        return null;
      }
    }
    return {
      contents,
      dev: stats.dev,
      ino: stats.ino,
      mode: stats.mode,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs
    };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
};

const sameLockSnapshot = (left: LockSnapshot, right: LockSnapshot): boolean =>
  left.contents === right.contents &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.mode === right.mode &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.ctimeMs === right.ctimeMs;

const recoverStaleLock = (
  path: string,
  deps: ResolvedEncryptedStateTransactionDeps
): boolean => {
  const snapshot = readLockSnapshot(path);
  if (!snapshot) return true;
  const now = deps.lockNowMs();
  if (now - snapshot.mtimeMs < deps.staleLockMs) return false;
  const metadata = parseLockMetadata(snapshot.contents);
  if (metadata) {
    if (deps.isProcessAlive(metadata.pid)) {
      if (!metadata.ownerStartTime) return false;
      const observedStartTime = deps.processStartTime(metadata.pid);
      if (!observedStartTime || observedStartTime === metadata.ownerStartTime) {
        return false;
      }
    }
    if (now - metadata.createdAtEpochMs < deps.staleLockMs) return false;
  }
  const confirmed = readLockSnapshot(path);
  if (!confirmed || !sameLockSnapshot(snapshot, confirmed)) return false;
  try {
    unlinkSync(path);
    syncDirectory(dirname(path));
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
};

export const waitForEncryptedStateLock = (
  deps: Pick<
    ResolvedEncryptedStateTransactionDeps,
    "lockNowMs" | "lockTimeoutMs" | "sleepSync"
  >,
  startedAt: number,
  attempt: number
): void => {
  const elapsed = deps.lockNowMs() - startedAt;
  if (elapsed >= deps.lockTimeoutMs) {
    throw new Error("Timed out acquiring the local secret store lock.");
  }
  const backoff = Math.min(10 * 2 ** Math.min(attempt, 4), 100);
  deps.sleepSync(Math.min(backoff, deps.lockTimeoutMs - elapsed));
};

const acquireStoreLock = (
  path: string,
  deps: ResolvedEncryptedStateTransactionDeps
): StoreLock => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const ownerToken = deps.randomBytes(32).toString("base64url");
  const ownerStartTime = deps.processStartTime(process.pid);
  const metadata: StoreLockMetadata = ownerStartTime
    ? {
        version: 2,
        ownerToken,
        pid: process.pid,
        createdAtEpochMs: deps.lockNowMs(),
        ownerStartTime
      }
    : {
        version: 1,
        ownerToken,
        pid: process.pid,
        createdAtEpochMs: deps.lockNowMs()
      };
  const startedAt = deps.lockNowMs();
  let attempt = 0;
  for (;;) {
    let descriptor: number | null = null;
    let created = false;
    try {
      descriptor = openSync(path, "wx", 0o600);
      created = true;
      writeFileSync(descriptor, `${JSON.stringify(metadata)}\n`, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      syncDirectory(dirname(path));
      return { path, ownerToken };
    } catch (error) {
      if (descriptor !== null) closeSync(descriptor);
      if (created) unlinkIfPresent(path);
      if (errorCode(error) !== "EEXIST") throw error;
    }
    if (recoverStaleLock(path, deps)) continue;
    waitForEncryptedStateLock(deps, startedAt, attempt);
    attempt += 1;
  }
};

const releaseStoreLock = (lock: StoreLock): void => {
  const snapshot = readLockSnapshot(lock.path);
  if (!snapshot) return;
  const metadata = parseLockMetadata(snapshot.contents);
  if (metadata?.ownerToken !== lock.ownerToken) return;
  const confirmed = readLockSnapshot(lock.path);
  if (!confirmed || !sameLockSnapshot(snapshot, confirmed)) return;
  unlinkIfPresent(lock.path);
  syncDirectory(dirname(lock.path));
};

const posixStorageBackend = (
  storePath: string,
  keyPath: string,
  deps: ResolvedEncryptedStateTransactionDeps
): EncryptedStateStorageBackend => ({
  open(mode) {
    const lock =
      mode === "mutation" ? acquireStoreLock(`${storePath}.lock`, deps) : null;
    let closed = false;
    return {
      storeExists: () => deps.existsSync(storePath),
      keyExists: () => deps.existsSync(keyPath),
      readStore: () => deps.readFileNoFollow(storePath),
      readKeyMaterial: () => deps.readFileNoFollow(keyPath),
      prepareKeyDirectory: () => {
        mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
      },
      writeInitialKey: (contents, uniqueToken) => {
        atomicWriteFile(keyPath, contents, uniqueToken, deps);
      },
      commitStore: (contents) => {
        if (!lock) throw new Error("Encrypted-state mutation lock is missing.");
        atomicWriteFile(storePath, contents, lock.ownerToken, deps);
      },
      close: () => {
        if (closed) return;
        closed = true;
        if (lock) releaseStoreLock(lock);
      }
    };
  }
});

const decodeBase64 = (value: string): Buffer => {
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value
    )
  ) {
    throw new Error("Encrypted local credential is malformed.");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error("Encrypted local credential is malformed.");
  }
  return decoded;
};

export const isEncryptedStateEnvelope = (
  candidate: unknown,
  isCanonicalTimestamp: (value: unknown) => boolean
): candidate is EncryptedStateEnvelope => {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return false;
  }
  const envelope = candidate as Record<string, unknown>;
  try {
    const iv = decodeBase64(String(envelope.iv));
    const tag = decodeBase64(String(envelope.tag));
    decodeBase64(String(envelope.ciphertext));
    return (
      Object.keys(envelope).length === 6 &&
      envelope.algorithm === "aes-256-gcm" &&
      iv.length === 12 &&
      tag.length === 16 &&
      isCanonicalTimestamp(envelope.createdAt) &&
      isCanonicalTimestamp(envelope.updatedAt) &&
      String(envelope.updatedAt) >= String(envelope.createdAt)
    );
  } catch {
    return false;
  }
};

export const encryptEncryptedStateValue = (
  key: Buffer,
  secret: string,
  now: string,
  deps: ResolvedEncryptedStateTransactionDeps,
  previous?: EncryptedStateEnvelope,
  aad?: string
): EncryptedStateEnvelope => {
  const iv = deps.randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final()
  ]);
  return {
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    createdAt: previous?.createdAt ?? now,
    updatedAt: now
  };
};

export const decryptEncryptedStateValue = (
  key: Buffer,
  envelope: EncryptedStateEnvelope,
  aad?: string
): string => {
  const iv = decodeBase64(envelope.iv);
  const tag = decodeBase64(envelope.tag);
  const ciphertext = decodeBase64(envelope.ciphertext);
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Encrypted local credential is malformed.");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final()
  ]).toString("utf8");
};

export const createEncryptedStateTransactionCore = <
  State,
  ParseOptions = never
>(
  options: CoreOptions<State, ParseOptions>
) => {
  const deps = resolveEncryptedStateTransactionDeps(options.deps);
  const backend =
    options.backend ??
    posixStorageBackend(options.storePath, options.keyPath, deps);
  let activeSession: EncryptedStateStorageSession | null = null;
  let readSessionActive = false;
  let mutationDepth = 0;
  let storageFaulted = false;
  let storageTransition = false;

  const assertUsable = (): void => {
    if (storageFaulted)
      throw new Error("Encrypted-state storage cleanup failed.");
    if (storageTransition)
      throw new Error(
        "Encrypted-state storage lifecycle transition in progress."
      );
  };
  const openStorage = (
    mode: Parameters<EncryptedStateStorageBackend["open"]>[0]
  ): EncryptedStateStorageSession => {
    assertUsable();
    storageTransition = true;
    try {
      return backend.open(mode);
    } finally {
      storageTransition = false;
    }
  };
  const finishSession = (
    session: EncryptedStateStorageSession,
    primary?: { error: unknown }
  ): void => {
    storageTransition = true;
    try {
      closeEncryptedStateSession(session, primary);
    } catch (error) {
      storageFaulted = true;
      throw error;
    } finally {
      storageTransition = false;
    }
  };

  const withStandalone = <Result>(
    mode: "standalone-read" | "standalone-key",
    action: (session: EncryptedStateStorageSession) => Result
  ): Result => {
    assertUsable();
    if (activeSession) return action(activeSession);
    const session = openStorage(mode);
    let primary: { error: unknown } | undefined;
    try {
      return action(session);
    } catch (error) {
      primary = { error };
      throw error;
    } finally {
      finishSession(session, primary);
    }
  };

  const readFrom = (
    session: EncryptedStateStorageSession,
    parseOptions?: ParseOptions
  ): State => {
    if (!session.storeExists()) {
      return options.createEmpty(deps.now().toISOString());
    }
    let raw: unknown;
    try {
      raw = JSON.parse(session.readStore());
    } catch {
      throw new Error("Local secret store is malformed.");
    }
    return options.parse(raw, parseOptions);
  };

  const read = (parseOptions?: ParseOptions): State =>
    withStandalone("standalone-read", (session) =>
      readFrom(session, parseOptions)
    );

  const readKeyFrom = (
    session: EncryptedStateStorageSession
  ): Buffer | null => {
    if (!session.keyExists()) return null;
    try {
      const keyMaterial = session.readKeyMaterial().trim();
      if (!/^[A-Za-z0-9+/]{43}=$/.test(keyMaterial)) return null;
      const decoded = Buffer.from(keyMaterial, "base64");
      if (decoded.length !== 32 || decoded.toString("base64") !== keyMaterial) {
        return null;
      }
      return scryptSync(keyMaterial, options.keySalt, 32);
    } catch {
      return null;
    }
  };

  const readKey = (): Buffer | null =>
    withStandalone("standalone-read", readKeyFrom);

  const readOrCreateKey = (): Buffer => {
    if (readSessionActive) {
      throw new Error(
        "Cannot create a key inside an encrypted-state read session."
      );
    }
    return withStandalone("standalone-key", (session) => {
      session.prepareKeyDirectory();
      if (!session.keyExists()) {
        if (session.storeExists()) {
          throw new Error("Local secret store key is missing or invalid.");
        }
        session.writeInitialKey(
          `${deps.randomBytes(32).toString("base64")}\n`,
          deps.randomBytes(32).toString("base64url")
        );
      }
      const key = readKeyFrom(session);
      if (!key)
        throw new Error("Local secret store key is missing or invalid.");
      return key;
    });
  };

  const encrypt = (
    key: Buffer,
    secret: string,
    now: string,
    previous?: EncryptedStateEnvelope,
    aad?: string
  ): EncryptedStateEnvelope =>
    encryptEncryptedStateValue(key, secret, now, deps, previous, aad);

  const decrypt = (
    key: Buffer,
    envelope: EncryptedStateEnvelope,
    aad?: string
  ): string => decryptEncryptedStateValue(key, envelope, aad);

  const readFailClosedFrom = (
    session: EncryptedStateStorageSession,
    parseOptions?: ParseOptions
  ): State | null => {
    try {
      return readFrom(session, parseOptions);
    } catch {
      return null;
    }
  };
  const readFailClosed = (parseOptions?: ParseOptions): State | null =>
    withStandalone("standalone-read", (session) =>
      readFailClosedFrom(session, parseOptions)
    );

  // POSIX reads remain unlocked and are not a snapshot. Callers must close
  // this synchronous scope in finally; nesting openReadSession and mutate on
  // the same core is unsupported. A native backend must retain its handles.
  const openReadSession = () => {
    assertUsable();
    if (readSessionActive || mutationDepth > 0) {
      throw new Error("Nested encrypted-state sessions are unsupported.");
    }
    const session = openStorage("read");
    readSessionActive = true;
    activeSession = session;
    let open = true;
    const assertOpen = (): void => {
      if (!open) throw new Error("Encrypted-state read session is closed.");
    };
    return {
      read: (parseOptions?: ParseOptions) => {
        assertOpen();
        return readFrom(session, parseOptions);
      },
      readFailClosed: (parseOptions?: ParseOptions) => {
        assertOpen();
        return readFailClosedFrom(session, parseOptions);
      },
      readKey: () => {
        assertOpen();
        return readKeyFrom(session);
      },
      close: () => {
        if (!open) return;
        open = false;
        readSessionActive = false;
        activeSession = null;
        finishSession(session);
      }
    };
  };

  const mutate = <Result>(input: {
    /** Exact domains whose invariants may change in this atomic replacement. */
    domains: readonly [EncryptedStateDomain, ...EncryptedStateDomain[]];
    apply: (state: State) => EncryptedStateMutationResult<Result>;
    parseOptions?: ParseOptions;
  }): Result => {
    assertUsable();
    if (readSessionActive || mutationDepth > 0) {
      throw new Error("Nested encrypted-state sessions are unsupported.");
    }
    // Force callers to declare domain edges and reject accidental duplicates.
    if (new Set(input.domains).size !== input.domains.length) {
      throw new Error("Encrypted-state transaction domains must be unique.");
    }
    mutationDepth += 1;
    try {
      const session = openStorage("mutation");
      activeSession = session;
      let primary: { error: unknown } | undefined;
      try {
        const state = readFrom(session, input.parseOptions);
        const outcome = input.apply(state);
        if (outcome.changed) {
          deps.beforeStoreCommit();
          session.commitStore(
            `${options.serialize ? options.serialize(state) : JSON.stringify(state, null, 2)}\n`
          );
        }
        return outcome.result;
      } catch (error) {
        primary = { error };
        throw error;
      } finally {
        activeSession = null;
        finishSession(session, primary);
      }
    } finally {
      mutationDepth -= 1;
    }
  };

  return {
    deps,
    read,
    readFailClosed,
    openReadSession,
    readKey,
    readOrCreateKey,
    encrypt,
    decrypt,
    mutate
  };
};
