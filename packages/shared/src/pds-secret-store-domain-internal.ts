import {
  closeEncryptedStateSession,
  createEncryptedStateTransactionCore,
  isEncryptedStateEnvelope,
  type EncryptedStateEnvelope,
  type EncryptedStateStorageBackend,
  type EncryptedStateTransactionDeps
} from "./encrypted-state-transaction-core.js";

const MAX_SECRET_BYTES = 2_000_000;
export const MAX_PDS_SECRET_STORE_BYTES = 32 * 1_024 * 1_024;
const MAX_SECRET_ENTRIES = 1_024;
const REFERENCE_PATTERN = /^[A-Za-z0-9._-]{1,240}$/;

interface PdsSecretState {
  schemaVersion: 1;
  updatedAt: string;
  secrets: Record<string, EncryptedStateEnvelope>;
}

type PdsSecretEnvelope = PdsSecretState["secrets"][string];
interface PdsSecretDomain {
  get(reference: string): string | null;
  put(reference: string, value: string): void;
  delete(reference: string): void;
}

const isCanonicalTimestamp = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const validReference = (value: string): boolean =>
  REFERENCE_PATTERN.test(value);

const assertReference = (reference: string): void => {
  if (!validReference(reference)) {
    throw new Error("PDS secret reference is invalid.");
  }
};

const assertValue = (value: string): void => {
  if (Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES) {
    throw new Error("PDS secret value is too large.");
  }
};

const serializeState = (state: PdsSecretState): string => {
  const serialized = JSON.stringify(state, null, 2);
  if (Buffer.byteLength(serialized, "utf8") > MAX_PDS_SECRET_STORE_BYTES) {
    throw new Error("PDS secret store is too large.");
  }
  return serialized;
};

const pdsSecretAad = (reference: string): string =>
  `koed:pds-secret:v1\n${reference}`;

const parseState = (value: unknown): PdsSecretState => {
  if (!isRecord(value) || Object.keys(value).length !== 3) {
    throw new Error("PDS secret store is malformed.");
  }
  if (
    value.schemaVersion !== 1 ||
    !isCanonicalTimestamp(value.updatedAt) ||
    !isRecord(value.secrets) ||
    Object.keys(value.secrets).length > MAX_SECRET_ENTRIES
  ) {
    throw new Error("PDS secret store is malformed.");
  }
  for (const [reference, envelope] of Object.entries(value.secrets)) {
    if (
      !validReference(reference) ||
      !isEncryptedStateEnvelope(envelope, isCanonicalTimestamp)
    ) {
      throw new Error("PDS secret store is malformed.");
    }
  }
  return value as unknown as PdsSecretState;
};

/**
 * Internal domain composition only. The caller must provide the complete
 * per-operation security guard; this is not a platform or storage authority.
 */
export const createPdsSecretDomain = (input: {
  storePath: string;
  keyPath: string;
  dependencies?: EncryptedStateTransactionDeps;
  backend?: EncryptedStateStorageBackend;
  guard: () => void;
}): PdsSecretDomain => {
  const guard = input.guard;
  const transaction = createEncryptedStateTransactionCore<
    PdsSecretState,
    never
  >({
    storePath: input.storePath,
    keyPath: input.keyPath,
    keySalt: "koed-pds-application-secret-store-v1",
    createEmpty: (now) => ({ schemaVersion: 1, updatedAt: now, secrets: {} }),
    parse: parseState,
    serialize: serializeState,
    deps: input.dependencies,
    backend: input.backend
  });

  return {
    get(reference) {
      assertReference(reference);
      guard();
      const reader = transaction.openReadSession();
      let primary: { error: unknown } | undefined;
      try {
        const state = reader.read();
        if (!Object.hasOwn(state.secrets, reference)) return null;
        const envelope = state.secrets[reference];
        if (!envelope) return null;
        const key = reader.readKey();
        if (!key)
          throw new Error("PDS secret store key is missing or invalid.");
        try {
          const value = transaction.decrypt(
            key,
            envelope,
            pdsSecretAad(reference)
          );
          assertValue(value);
          return value;
        } catch {
          throw new Error("PDS secret store value is invalid.");
        }
      } catch (error) {
        primary = { error };
        throw error;
      } finally {
        closeEncryptedStateSession(reader, primary);
      }
    },
    put(reference, value) {
      assertReference(reference);
      assertValue(value);
      guard();
      transaction.mutate({
        domains: ["pds_secret"],
        apply: (state) => {
          const now = transaction.deps.now().toISOString();
          const key = transaction.readOrCreateKey();
          const previous = Object.hasOwn(state.secrets, reference)
            ? state.secrets[reference]
            : undefined;
          if (
            !previous &&
            Object.keys(state.secrets).length >= MAX_SECRET_ENTRIES
          ) {
            throw new Error("PDS secret store has too many entries.");
          }
          const envelope = transaction.encrypt(
            key,
            value,
            now,
            previous,
            pdsSecretAad(reference)
          ) as PdsSecretEnvelope;
          Object.defineProperty(state.secrets, reference, {
            configurable: true,
            enumerable: true,
            value: envelope,
            writable: true
          });
          state.updatedAt = now;
          return { result: undefined, changed: true };
        }
      });
    },
    delete(reference) {
      assertReference(reference);
      guard();
      transaction.mutate({
        domains: ["pds_secret"],
        apply: (state) => {
          if (!Object.hasOwn(state.secrets, reference)) {
            return { result: undefined, changed: false };
          }
          if (!transaction.readKey()) {
            throw new Error("PDS secret store key is missing or invalid.");
          }
          delete state.secrets[reference];
          state.updatedAt = transaction.deps.now().toISOString();
          return { result: undefined, changed: true };
        }
      });
    }
  };
};
