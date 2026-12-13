import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";
import type {
  EncryptedStateStorageBackend,
  EncryptedStateStorageSession
} from "./encrypted-state-transaction-core.js";

type Mode = Parameters<EncryptedStateStorageBackend["open"]>[0];
type File = "store" | "key";
const limit = 32 * 1024 * 1024 + 65536;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Trusted synchronous provider. A session owns verified directory and ancestor
 * handles, and serializes cooperating writers until close. It maps the two
 * roles to the existing configured paths, including different directories.
 * Reads are handle-relative and return null only for verified absence. Create
 * is exclusive; replace is flushed and atomic. A read scope must not create
 * anything. Failed opens clean up their handles. No method starts async work.
 *
 * The held-file provider maps the supported layouts to native operations;
 * installation trust and home provisioning are separate responsibilities.
 */
export interface WindowsFileStateSession {
  read(file: File): Buffer | null;
  prepareKeyDirectory(): void;
  create(file: File, contents: Buffer): void;
  replace(file: File, contents: Buffer): void;
  close(): void;
}

export interface WindowsFileStateProvider {
  open(mode: Mode): WindowsFileStateSession | null;
}

/**
 * Used only with an explicitly registered Windows home.
 * Its native-sized 32 MiB + 64 KiB file cap is stricter than the POSIX core;
 * oversized existing stores require a deliberate portability decision.
 */
export function createWindowsFileStateBackend(
  provider: WindowsFileStateProvider
): EncryptedStateStorageBackend {
  return {
    open(mode): EncryptedStateStorageSession {
      let native: WindowsFileStateSession | null;
      try {
        native = provider.open(mode);
      } catch {
        throw new Error("Windows file-state session could not be opened.");
      }
      if (
        native !== null &&
        (typeof native !== "object" || Array.isArray(native))
      )
        throw new Error("Windows file-state session could not be opened.");
      if (native === null && (mode === "mutation" || mode === "standalone-key"))
        throw new Error("Windows file-state session could not be opened.");
      if (native) {
        const methods = [
          "read",
          "prepareKeyDirectory",
          "create",
          "replace",
          "close"
        ] as const;
        try {
          if (
            methods.some((name) => {
              const method = native![name];
              return (
                typeof method !== "function" ||
                method.constructor?.name === "AsyncFunction"
              );
            })
          )
            throw new Error("Invalid native session.");
        } catch {
          const primary = new Error(
            "Windows file-state session could not be opened."
          );
          try {
            const close = native.close;
            if (typeof close === "function" && close.call(native) !== undefined)
              throw new Error("Invalid close result.");
          } catch {
            throw new AggregateError(
              [primary, new Error("Windows file-state cleanup failed.")],
              "Windows file-state open and cleanup failed."
            );
          }
          throw primary;
        }
      }
      let closed = false;
      const check = (): void => {
        if (closed) throw new Error("Windows file-state session is closed.");
      };
      const call = <T>(action: () => T): T => {
        try {
          return action();
        } catch {
          throw new Error("Windows file-state operation failed.");
        }
      };
      const read = (file: File): Buffer | null => {
        check();
        if (!native) return null;
        const bytes = call(() => native!.read(file));
        if (bytes !== null && (!Buffer.isBuffer(bytes) || bytes.length > limit))
          throw new Error("Windows file-state operation failed.");
        return bytes;
      };
      const text = (file: File): string => {
        const bytes = read(file);
        if (bytes === null)
          throw new Error("Windows file-state file is missing.");
        try {
          return decoder.decode(bytes);
        } catch {
          throw new Error("Windows file-state file is invalid.");
        }
      };
      const writable = (keyOnly = false): WindowsFileStateSession => {
        check();
        if (
          !native ||
          (mode !== "mutation" && !(keyOnly && mode === "standalone-key"))
        )
          throw new Error("Windows file-state session is read-only.");
        return native;
      };
      const encode = (contents: string): Buffer => {
        const bytes = Buffer.from(contents, "utf8");
        if (bytes.length > limit)
          throw new Error("Windows file-state file is too large.");
        return bytes;
      };
      const runVoid = (action: () => void): void => {
        if (call(action) !== undefined)
          throw new Error("Windows file-state operation failed.");
      };
      return {
        storeExists: () => read("store") !== null,
        keyExists: () => read("key") !== null,
        readStore: () => text("store"),
        readKeyMaterial: () => text("key"),
        prepareKeyDirectory: () => {
          const s = writable(true);
          runVoid(() => s.prepareKeyDirectory());
        },
        writeInitialKey: (contents) => {
          const s = writable(true);
          runVoid(() => s.create("key", encode(contents)));
        },
        commitStore: (contents) => {
          const s = writable();
          const bytes = encode(contents);
          if (read("store") === null) runVoid(() => s.create("store", bytes));
          else runVoid(() => s.replace("store", bytes));
        },
        close: () => {
          if (closed) return;
          closed = true;
          if (native) runVoid(() => native!.close());
        }
      };
    }
  };
}
