import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEncryptedStateTransactionCore,
  isEncryptedStateEnvelope,
  type EncryptedStateEnvelope
} from "./encrypted-state-transaction-core.js";
import {
  createWindowsFileStateBackend,
  type WindowsFileStateProvider
} from "./windows-file-state-backend-internal.js";

type State = { schemaVersion: 1; value: string };
const parseEnvelope = (text: string): EncryptedStateEnvelope => {
  const value: unknown = JSON.parse(text);
  if (
    !isEncryptedStateEnvelope(
      value,
      (timestamp) =>
        typeof timestamp === "string" &&
        timestamp === "2026-01-01T00:00:00.000Z"
    )
  )
    throw new Error("Invalid fixture envelope.");
  return value;
};
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "koed-file-state-"));
  roots.push(root);
  const storePath = join(root, "state.json");
  const keyPath = join(root, "state.key");
  const paths = { store: storePath, key: keyPath };
  const provider: WindowsFileStateProvider = {
    open() {
      return {
        read(file) {
          try {
            return readFileSync(paths[file]);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          }
        },
        prepareKeyDirectory() {},
        create(file, bytes) {
          writeFileSync(paths[file], bytes, { flag: "wx", mode: 0o600 });
        },
        replace(file, bytes) {
          writeFileSync(paths[file], bytes);
        },
        close() {}
      };
    }
  };
  const options = {
    storePath,
    keyPath,
    keySalt: "file-state-test",
    createEmpty: (): State => ({ schemaVersion: 1, value: "" }),
    parse: (raw: unknown): State => {
      if (
        !raw ||
        typeof raw !== "object" ||
        (raw as State).schemaVersion !== 1 ||
        typeof (raw as State).value !== "string"
      )
        throw new Error("invalid state");
      return raw as State;
    }
  };
  return {
    storePath,
    keyPath,
    provider,
    posix: createEncryptedStateTransactionCore(options),
    windows: createEncryptedStateTransactionCore({
      ...options,
      backend: createWindowsFileStateBackend(provider)
    })
  };
}

describe("Windows file-state backend", () => {
  it("closes an opened session when provider validation throws and reports cleanup failure", () => {
    let closes = 0;
    const session = {
      get read(): never {
        throw new Error("private provider detail");
      },
      close() {
        closes++;
        throw new Error("private cleanup detail");
      }
    };
    const backend = createWindowsFileStateBackend({
      open: () => session as never
    });
    expect(() => backend.open("read")).toThrow(AggregateError);
    expect(closes).toBe(1);
  });
  it("reads and writes the same state and key material in both core implementations", () => {
    const f = fixture();
    f.posix.mutate({
      domains: ["pds_secret"],
      apply: (state) => {
        const key = f.posix.readOrCreateKey();
        state.value = JSON.stringify(
          f.posix.encrypt(
            key,
            "posix secret",
            "2026-01-01T00:00:00.000Z",
            undefined,
            "record"
          )
        );
        return { result: null, changed: true };
      }
    });
    const key = readFileSync(f.keyPath);
    expect(key.toString()).toMatch(/^[A-Za-z0-9+/]{43}=\n$/);
    expect(f.windows.readKey()).toEqual(f.posix.readKey());
    expect(
      f.windows.decrypt(
        f.windows.readKey()!,
        parseEnvelope(f.windows.read().value),
        "record"
      )
    ).toBe("posix secret");
    f.windows.mutate({
      domains: ["pds_secret"],
      apply: (state) => {
        state.value = JSON.stringify(
          f.windows.encrypt(
            f.windows.readKey()!,
            "windows secret",
            "2026-01-01T00:00:00.000Z",
            undefined,
            "record"
          )
        );
        return { result: null, changed: true };
      }
    });
    expect(
      f.posix.decrypt(
        f.posix.readKey()!,
        parseEnvelope(f.posix.read().value),
        "record"
      )
    ).toBe("windows secret");
    expect(readFileSync(f.keyPath)).toEqual(key);
  });

  it.each([undefined, "corrupt\n"])(
    "preserves existing state when key is missing or corrupt",
    (key) => {
      const f = fixture();
      const state = '{"schemaVersion":1,"value":"unchanged"}\n';
      writeFileSync(f.storePath, state);
      if (key !== undefined) writeFileSync(f.keyPath, key);
      expect(() => f.windows.readOrCreateKey()).toThrow(
        /key is missing or invalid/
      );
      expect(readFileSync(f.storePath, "utf8")).toBe(state);
      if (key !== undefined) expect(readFileSync(f.keyPath, "utf8")).toBe(key);
    }
  );

  it("allows keyless metadata updates and retains standalone key semantics", () => {
    const f = fixture();
    f.windows.mutate({
      domains: ["pds_secret"],
      apply: (state) => {
        state.value = "metadata";
        return { result: null, changed: true };
      }
    });
    expect(f.posix.read().value).toBe("metadata");
    expect(() => f.windows.readOrCreateKey()).toThrow(
      /key is missing or invalid/
    );
    const fresh = fixture();
    expect(fresh.windows.readOrCreateKey()).toEqual(fresh.posix.readKey());
  });

  it("rejects mutations in reads and use after close", () => {
    const f = fixture();
    const session = createWindowsFileStateBackend(f.provider).open("read");
    expect(() => session.commitStore("{}")).toThrow(/read-only/);
    expect(() => session.writeInitialKey("key", "token")).toThrow(/read-only/);
    session.close();
    expect(() => session.storeExists()).toThrow(/closed/);
  });
});
