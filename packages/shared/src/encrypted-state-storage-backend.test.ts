import { describe, expect, it } from "vitest";
import {
  closeEncryptedStateSession,
  createEncryptedStateTransactionCore,
  type EncryptedStateStorageBackend,
  type EncryptedStateStorageSession
} from "./encrypted-state-transaction-core.js";

type State = { schemaVersion: 1; value: string };

const fixture = (initial?: { store?: string; key?: string }) => {
  let store = initial?.store;
  let key = initial?.key;
  let closeError: Error | undefined;
  let commitError: Error | undefined;
  let onOpen: (() => void) | undefined;
  let onClose: (() => void) | undefined;
  let mutationOpen = false;
  const events: string[] = [];
  const backend: EncryptedStateStorageBackend = {
    open(mode) {
      onOpen?.();
      if (mode === "mutation" && mutationOpen)
        throw new Error("already locked");
      if (mode === "mutation") mutationOpen = true;
      events.push(`open:${mode}`);
      let closed = false;
      const check = (): void => {
        if (closed) throw new Error("backend session closed");
      };
      const session: EncryptedStateStorageSession = {
        storeExists: () => {
          check();
          return store !== undefined;
        },
        keyExists: () => {
          check();
          return key !== undefined;
        },
        readStore: () => {
          check();
          if (store === undefined) throw new Error("missing store");
          return store;
        },
        readKeyMaterial: () => {
          check();
          if (key === undefined) throw new Error("missing key");
          return key;
        },
        prepareKeyDirectory: () => {
          check();
          events.push("prepare-key");
        },
        writeInitialKey: (contents) => {
          check();
          if (mode !== "mutation" && mode !== "standalone-key")
            throw new Error("wrong write scope");
          if (key !== undefined) throw new Error("key already exists");
          events.push("write-key");
          key = contents;
        },
        commitStore: (contents) => {
          check();
          if (mode !== "mutation") throw new Error("wrong commit scope");
          events.push("commit");
          if (commitError) throw commitError;
          store = contents;
        },
        close: () => {
          if (closed) return;
          closed = true;
          if (mode === "mutation") mutationOpen = false;
          events.push(`close:${mode}`);
          onClose?.();
          if (closeError) throw closeError;
        }
      };
      return session;
    }
  };
  const core = createEncryptedStateTransactionCore<State>({
    storePath: "/unused/state",
    keyPath: "/unused/key",
    keySalt: "synthetic-backend",
    createEmpty: () => ({ schemaVersion: 1, value: "" }),
    parse: (raw) => {
      if (!raw || typeof raw !== "object" || (raw as State).schemaVersion !== 1)
        throw new Error("invalid state");
      return raw as State;
    },
    backend
  });
  return {
    core,
    events,
    snapshot: () => ({ store, key }),
    setCloseError: (error?: Error) => {
      closeError = error;
    },
    setCommitError: (error?: Error) => {
      commitError = error;
    },
    setHooks: (open?: () => void, close?: () => void) => {
      onOpen = open;
      onClose = close;
    }
  };
};

describe("encrypted-state storage backend contract", () => {
  it.each(["read", "standalone-read", "standalone-key", "mutation"] as const)(
    "rejects reentrant core operations while opening and closing %s sessions",
    (mode) => {
      const f = fixture();
      let calls = 0;
      const assertTransition = (): void => {
        calls += 1;
        expect(() => f.core.read()).toThrow("lifecycle transition");
        expect(() => f.core.readKey()).toThrow("lifecycle transition");
        expect(() => f.core.readOrCreateKey()).toThrow("lifecycle transition");
        expect(() => f.core.openReadSession()).toThrow("lifecycle transition");
        expect(() =>
          f.core.mutate({
            domains: ["pds_secret"],
            apply: () => ({ result: null, changed: false })
          })
        ).toThrow("lifecycle transition");
      };
      f.setHooks(assertTransition, assertTransition);
      if (mode === "read") {
        const reader = f.core.openReadSession();
        reader.close();
      } else if (mode === "standalone-read") {
        f.core.read();
      } else if (mode === "standalone-key") {
        f.core.readOrCreateKey();
      } else {
        f.core.mutate({
          domains: ["pds_secret"],
          apply: () => ({ result: null, changed: false })
        });
      }
      expect(calls).toBe(2);
    }
  );
  it("holds one mutation session through key creation and commit, and one read session for state and key", () => {
    const f = fixture();
    let writtenKey: Buffer | undefined;
    const result = f.core.mutate({
      domains: ["pds_secret"],
      apply: (state) => {
        writtenKey = f.core.readOrCreateKey();
        expect(f.core.readKey()).toEqual(writtenKey);
        state.value = "fixture";
        return { result: "committed", changed: true };
      }
    });
    expect(result).toBe("committed");
    expect(f.events).toEqual([
      "open:mutation",
      "prepare-key",
      "write-key",
      "commit",
      "close:mutation"
    ]);
    f.events.length = 0;
    const reader = f.core.openReadSession();
    try {
      expect(reader.read().value).toBe("fixture");
      expect(f.core.readKey()).toEqual(writtenKey);
      expect(() => f.core.readOrCreateKey()).toThrow("Cannot create a key");
      expect(() =>
        f.core.mutate({
          domains: ["pds_secret"],
          apply: () => ({ result: null, changed: false })
        })
      ).toThrow("Nested");
      expect(f.events).toEqual(["open:read"]);
    } finally {
      reader.close();
    }
    expect(f.events).toEqual(["open:read", "close:read"]);
    expect(() => reader.readKey()).toThrow("session is closed");
  });

  it.each([undefined, "corrupt"])(
    "preserves an existing store with missing or corrupt key %s",
    (key) => {
      const original = '{"schemaVersion":1,"value":"preserve"}\n';
      const f = fixture({ store: original, key });
      expect(() =>
        f.core.mutate({
          domains: ["pds_secret"],
          apply: () => {
            f.core.readOrCreateKey();
            return { result: null, changed: true };
          }
        })
      ).toThrow("key is missing or invalid");
      expect(f.snapshot()).toEqual({ store: original, key });
      expect(f.events).not.toContain("write-key");
      expect(f.events).not.toContain("commit");
      expect(f.events.at(-1)).toBe("close:mutation");
    }
  );

  it("uses standalone scope for direct key creation and does not open a nested mutation", () => {
    const f = fixture();
    expect(f.core.readOrCreateKey()).toHaveLength(32);
    expect(f.events).toEqual([
      "open:standalone-key",
      "prepare-key",
      "write-key",
      "close:standalone-key"
    ]);
    f.events.length = 0;
    f.core.mutate({
      domains: ["pds_secret"],
      apply: () => {
        expect(() =>
          f.core.mutate({
            domains: ["pds_secret"],
            apply: () => ({ result: null, changed: false })
          })
        ).toThrow("Nested");
        expect(f.core.readKey()).toHaveLength(32);
        return { result: null, changed: false };
      }
    });
    expect(f.events).toEqual(["open:mutation", "close:mutation"]);
  });

  it("reports operation and cleanup failures without losing either", () => {
    const f = fixture();
    const operation = new Error("synthetic operation failure"),
      cleanup = new Error("synthetic cleanup failure");
    f.setCloseError(cleanup);
    let thrown: unknown;
    try {
      f.core.mutate({
        domains: ["pds_secret"],
        apply: () => {
          throw operation;
        }
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([operation, cleanup]);
    expect((thrown as AggregateError).cause).toBe(cleanup);
    expect((thrown as AggregateError).message).toBe(
      "Encrypted-state operation and cleanup failed."
    );
    expect(() => f.core.read()).toThrow("storage cleanup failed");

    const scoped = fixture();
    scoped.setCloseError(cleanup);
    const reader = scoped.core.openReadSession();
    expect(() =>
      closeEncryptedStateSession(reader, { error: operation })
    ).toThrow(AggregateError);
    expect(() => reader.read()).toThrow("session is closed");
    expect(() => scoped.core.openReadSession()).toThrow(
      "storage cleanup failed"
    );
  });

  it("surfaces commit or close failure and never retries a possibly committed write", () => {
    const commitFailure = new Error("synthetic commit failure"),
      closeFailure = new Error("synthetic close failure");
    const failed = fixture();
    failed.setCommitError(commitFailure);
    expect(() =>
      failed.core.mutate({
        domains: ["pds_secret"],
        apply: (state) => {
          state.value = "new";
          return { result: null, changed: true };
        }
      })
    ).toThrow(commitFailure);
    expect(failed.snapshot().store).toBeUndefined();
    expect(failed.events.filter((event) => event === "commit")).toHaveLength(1);
    expect(failed.events.at(-1)).toBe("close:mutation");
    const committed = fixture();
    committed.setCloseError(closeFailure);
    expect(() =>
      committed.core.mutate({
        domains: ["pds_secret"],
        apply: (state) => {
          state.value = "new";
          return { result: null, changed: true };
        }
      })
    ).toThrow(closeFailure);
    expect(JSON.parse(committed.snapshot().store ?? "null")).toMatchObject({
      value: "new"
    });
    expect(committed.events.filter((event) => event === "commit")).toHaveLength(
      1
    );
  });
});
