import { Buffer } from "node:buffer";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import { win32 } from "node:path";
import {
  registerWindowsStateHome,
  type WindowsStateFiles
} from "./windows-file-state-provider-internal.js";
import {
  resolveEncryptedStateTransactionDeps,
  waitForEncryptedStateLock
} from "./encrypted-state-transaction-core.js";
import type {
  WindowsPrivateHomeBinding,
  WindowsPrivateHomeScope
} from "./windows-private-home-internal.js";

interface Identity {
  volumeGuid: string;
  fileId: string;
}
/** Extracted addon surface; not a qualified production native binding. */
export interface WindowsPrivateHomeNative extends WindowsStateFiles {
  currentUserSid(): string;
  systemRoot(): string;
  probeRootAbsent(path: string): boolean;
  confirmProfileCreation?(): boolean;
  createRootExclusive(path: string): object;
  createLock(root: unknown): boolean;
  openLock(root: unknown): boolean;
  revalidateLocked(root: unknown): boolean;
  heldIdentity(root: unknown): Identity;
  createChildExclusive(root: unknown, name: string): object;
  createRuntimeHomeExclusive(root: unknown, name: string): object;
  revalidateRuntimeHome(home: unknown): boolean;
  openChild(root: unknown, name: string): object;
  detachNamespace(parent: object, home: object, desktop: object): void;
  revalidateDetachedNamespace(
    parent: object,
    home: object,
    desktop: object
  ): boolean;
  readDetachedManifest(parent: object, home: object, desktop: object): Buffer;
  read(root: unknown, name: string): Buffer | null;
  create(root: unknown, name: string, bytes: Buffer): void;
  holdManifest(root: unknown): void;
  readHeldManifest(root: unknown): Buffer;
  close(root: unknown): void;
}
export interface WindowsPrivateHomeDpapi {
  protect(bytes: Buffer): Buffer;
  unprotect(bytes: Buffer): Buffer;
}
const fail = () =>
  new Error("Windows private home native binding unavailable or unverified.");
const done = (result: unknown): void => {
  if (result !== undefined) throw fail();
};
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const same = (a: unknown, b: Buffer): boolean =>
  Buffer.isBuffer(a) && a.length === b.length && timingSafeEqual(a, b);
const identity = (value: Identity): Identity => {
  if (
    !value ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
      value.volumeGuid
    ) ||
    !/^[a-f0-9]{16}:[a-f0-9]{32}$/.test(value.fileId)
  )
    throw fail();
  return { volumeGuid: value.volumeGuid, fileId: value.fileId };
};

/**
 * The `slot` must come from an authenticated application
 * decision. The addon must implement its documented held-handle guarantees;
 * no supplied native binary or system namespace is yet production-qualified.
 */
export function createWindowsPrivateHomeNativeBinding(
  native: WindowsPrivateHomeNative,
  dpapi: WindowsPrivateHomeDpapi,
  slot: string
): WindowsPrivateHomeBinding {
  if (!/^[a-z0-9-]{1,32}$/.test(slot)) throw fail();
  const sid = native.currentUserSid();
  if (typeof sid !== "string" || !/^S-1-(?:\d+-){1,14}\d+$/.test(sid))
    throw fail();
  const rootName =
    "koed-user-" +
    digest(`koed-private-home-root-v1\0${sid}\0${slot}`).slice(0, 32);
  const childA =
    "koed-home-" +
    digest(`koed-private-home-koed-v1\0${sid}\0${slot}`).slice(0, 32);
  const childB =
    "koed-desktop-" +
    digest(`koed-private-home-desktop-v1\0${sid}\0${slot}`).slice(0, 32);
  const systemRoot = native.systemRoot();
  if (typeof systemRoot !== "string" || !/^[A-Za-z]:\\$/.test(systemRoot))
    throw fail();
  const root = win32.join(systemRoot, rootName);
  const paths = Object.freeze({
    koedHome: win32.join(root, childA),
    desktopData: win32.join(root, childB)
  });
  return Object.freeze({
    rootAbsent: () => native.probeRootAbsent(root),
    confirmProfileCreation() {
      if (!native.confirmProfileCreation) throw fail();
      return native.confirmProfileCreation();
    },
    open(): WindowsPrivateHomeScope {
      let parent: object | undefined,
        first: object | undefined,
        second: object | undefined,
        key: Buffer | undefined;
      let closed = false;
      let detached = false;
      const registrations: Array<() => void> = [];
      const acquire = (handle: object) => {
        const deps = resolveEncryptedStateTransactionDeps();
        const start = deps.lockNowMs();
        for (let attempt = 0; ; attempt++) {
          const result = native.openLock(handle);
          if (result === true) return;
          if (result !== false) throw fail();
          waitForEncryptedStateLock(deps, start, attempt);
        }
      };
      // Keep transaction locks separate from the long-lived directory handles.
      const prepareLock = (path: string, held: object, fresh: boolean) => {
        const session = native.openRoot(path);
        try {
          const actual = identity(native.heldIdentity(session));
          const expected = identity(native.heldIdentity(held));
          if (
            actual.volumeGuid !== expected.volumeGuid ||
            actual.fileId !== expected.fileId
          )
            throw fail();
          if (fresh) {
            if (native.createLock(session) !== true) throw fail();
          } else acquire(session);
          // The server's normal ensureKoedHome creates config before its
          // first credential operation. Provision it with a protected DACL
          // here, and inherit the private ACL for ordinary config files.
          if (path === paths.koedHome) {
            const config = fresh
              ? native.createRuntimeHomeExclusive(session, "config")
              : native.openChild(session, "config");
            try {
              if (native.revalidateRuntimeHome(config) !== true) throw fail();
            } finally {
              done(native.close(config));
            }
          }
        } finally {
          done(native.close(session));
        }
      };
      const transform = (
        mode: "protect" | "unprotect",
        bytes: Buffer
      ): Buffer => {
        if (!parent || native.revalidateLocked(parent) !== true) throw fail();
        const result = dpapi[mode](bytes);
        if (!Buffer.isBuffer(result)) throw fail();
        try {
          if (native.revalidateLocked(parent) !== true) throw fail();
          return result;
        } catch (error) {
          if (mode === "unprotect") result.fill(0);
          throw error;
        }
      };
      const context = (): Buffer =>
        Buffer.from(
          digest(
            `koed-private-home-anchor-v1\0${sid}\0${slot}\0${JSON.stringify(identity(native.heldIdentity(parent)))}`
          ),
          "hex"
        );
      const binding = (): Buffer =>
        Buffer.from(
          `${JSON.stringify({ version: 1, sid, slot, root: identity(native.heldIdentity(parent)), childA, childB })}\n`
        );
      const record = (): Buffer => {
        if (!key) throw fail();
        const body = JSON.stringify({
          version: 1,
          sid,
          slot,
          root: identity(native.heldIdentity(parent)),
          childA,
          childB,
          first: identity(native.heldIdentity(first)),
          second: identity(native.heldIdentity(second))
        });
        const tag = createHmac("sha256", key)
          .update("koed-private-home-record-v1\0")
          .update(body)
          .digest("hex");
        return Buffer.from(`${JSON.stringify({ body, tag })}\n`);
      };
      const check = (): boolean => {
        if (detached) {
          if (
            closed ||
            !parent ||
            !first ||
            !second ||
            !key ||
            native.currentUserSid() !== sid
          )
            return false;
          return (
            native.revalidateDetachedNamespace(parent, first, second) ===
              true &&
            same(native.readDetachedManifest(parent, first, second), record())
          );
        }
        if (
          closed ||
          !parent ||
          !first ||
          !second ||
          !key ||
          native.currentUserSid() !== sid ||
          native.revalidateLocked(parent) !== true ||
          native.revalidateRuntimeHome(first) !== true ||
          native.revalidateRuntimeHome(second) !== true ||
          !same(native.read(parent, "binding.json"), binding()) ||
          !same(native.readHeldManifest(parent), record())
        )
          return false;
        const protectedKey = native.read(parent, "pds-key.dpapi");
        if (!Buffer.isBuffer(protectedKey)) return false;
        let clear: Buffer | undefined;
        try {
          clear = transform("unprotect", protectedKey);
          return (
            Buffer.isBuffer(clear) &&
            clear.length === 64 &&
            same(clear.subarray(0, 32), context()) &&
            same(clear.subarray(32), key)
          );
        } finally {
          if (Buffer.isBuffer(clear)) clear.fill(0);
        }
      };
      const activate = () => {
        if (!parent || !first || !second || !check()) throw fail();
        done(native.detachNamespace(parent, first, second));
        detached = true;
        if (!check()) throw fail();
        registrations.push(
          registerWindowsStateHome(native, paths.koedHome, first, true, {
            desktop: paths.desktopData,
            dpapi,
            check
          })
        );
        registrations.push(
          registerWindowsStateHome(native, paths.desktopData, second, false)
        );
        return paths;
      };
      return {
        createExclusive() {
          if (closed || parent) throw fail();
          parent = native.createRootExclusive(root);
          if (native.createLock(parent) !== true) throw fail();
          done(native.create(parent, "binding.json", binding()));
          key = randomBytes(32);
          const payload = Buffer.concat([context(), key]);
          try {
            const protectedKey = transform("protect", payload);
            if (!Buffer.isBuffer(protectedKey)) throw fail();
            done(native.create(parent, "pds-key.dpapi", protectedKey));
          } finally {
            payload.fill(0);
          }
          first = native.createRuntimeHomeExclusive(parent, childA);
          second = native.createRuntimeHomeExclusive(parent, childB);
          prepareLock(paths.koedHome, first, true);
          prepareLock(paths.desktopData, second, true);
          done(native.create(parent, "installation.json", record()));
          done(native.holdManifest(parent));
          return activate();
        },
        openExisting() {
          if (closed || parent) throw fail();
          parent = native.openRoot(root);
          acquire(parent);
          if (!same(native.read(parent, "binding.json"), binding()))
            throw fail();
          const protectedKey = native.read(parent, "pds-key.dpapi");
          if (!Buffer.isBuffer(protectedKey)) throw fail();
          const clear = transform("unprotect", protectedKey);
          try {
            if (
              !Buffer.isBuffer(clear) ||
              clear.length !== 64 ||
              !same(clear.subarray(0, 32), context())
            )
              throw fail();
            key = Buffer.from(clear.subarray(32));
          } finally {
            if (Buffer.isBuffer(clear)) clear.fill(0);
          }
          done(native.holdManifest(parent));
          first = native.openChild(parent, childA);
          second = native.openChild(parent, childB);
          if (!check()) throw fail();
          prepareLock(paths.koedHome, first, false);
          prepareLock(paths.desktopData, second, false);
          return activate();
        },
        revalidate: check,
        close() {
          if (closed) return;
          closed = true;
          for (const unregister of registrations.splice(0)) unregister();
          const errors: unknown[] = [];
          try {
            for (const handle of [second, first, parent]) {
              if (handle === undefined) continue;
              try {
                if (native.close(handle) !== undefined) throw fail();
              } catch (error) {
                errors.push(error);
              }
            }
          } finally {
            key?.fill(0);
          }
          if (errors.length)
            throw new AggregateError(
              errors,
              "Windows private home native cleanup failed."
            );
        }
      };
    }
  });
}
