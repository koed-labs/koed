import { describe, expect, it, vi } from "vitest";
import type { EncryptedStateStorageBackend } from "./encrypted-state-transaction-core.js";
import { createPdsSecretDomain } from "./pds-secret-store-domain-internal.js";

function fixture() {
  let store: string | null = null,
    key: string | null = null;
  const guard = vi.fn();
  const backend: EncryptedStateStorageBackend = {
    open: () => ({
      storeExists: () => store !== null,
      keyExists: () => key !== null,
      readStore: () => {
        if (store === null) throw Error("missing store");
        return store;
      },
      readKeyMaterial: () => {
        if (key === null) throw Error("missing key");
        return key;
      },
      prepareKeyDirectory: () => {},
      writeInitialKey: (value) => {
        if (key !== null) throw Error("key exists");
        key = value;
      },
      commitStore: (value) => {
        store = value;
      },
      close: () => {}
    })
  };
  const domain = createPdsSecretDomain({
    storePath: "/synthetic/store",
    keyPath: "/synthetic/key",
    backend,
    guard
  });
  return {
    domain,
    guard,
    state: () => store,
    setState: (value: string) => {
      store = value;
    }
  };
}

describe("PDS internal transaction domain", () => {
  it("uses the supplied guard on every valid operation and preserves normal CRUD", () => {
    const { domain, guard } = fixture();
    expect(domain.get("missing")).toBeNull();
    domain.put("ref", "first");
    expect(domain.get("ref")).toBe("first");
    domain.put("ref", "second");
    expect(domain.get("ref")).toBe("second");
    domain.delete("ref");
    expect(domain.get("ref")).toBeNull();
    expect(guard).toHaveBeenCalledTimes(7);
  });
  it("does not touch state when the guard rejects an operation", () => {
    const { domain, guard, state } = fixture();
    domain.put("ref", "preserve");
    const before = state();
    guard.mockImplementation(() => {
      throw Error("synthetic guard rejection");
    });
    expect(() => domain.get("ref")).toThrow("synthetic guard rejection");
    expect(() => domain.put("ref", "replace")).toThrow(
      "synthetic guard rejection"
    );
    expect(() => domain.delete("ref")).toThrow("synthetic guard rejection");
    expect(state()).toBe(before);
  });
  it("preserves malformed state instead of rewriting it", () => {
    const { domain, setState, state } = fixture();
    const malformed = '{"schemaVersion":1,"updatedAt":"invalid","secrets":{}}';
    setState(malformed);
    expect(() => domain.put("ref", "value")).toThrow("malformed");
    expect(state()).toBe(malformed);
  });
});
