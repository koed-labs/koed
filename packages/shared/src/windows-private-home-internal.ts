import { win32 } from "node:path";

/**
 * The binding holds the namespace until close. `createExclusive` must
 * create and authenticate a new protected root and its children, never adopt,
 * repair, overwrite, or delete an existing object, and preserve partial work.
 * `openExisting` must authenticate a committed binding without creating or
 * repairing anything. `revalidate` must verify the same held objects and
 * committed binding. All methods are synchronous.
 */
export interface WindowsPrivateHomeScope {
  createExclusive(): { koedHome: string; desktopData: string };
  openExisting(): { koedHome: string; desktopData: string };
  revalidate(): boolean;
  close(): void;
}

export interface WindowsPrivateHomeBinding {
  open(): WindowsPrivateHomeScope;
  // Only an interactive Desktop can offer an independent first installation.
  rootAbsent?(): boolean;
  confirmProfileCreation?(): boolean;
}

export interface WindowsPrivateHomeLease {
  readonly koedHome: string;
  readonly desktopData: string;
  revalidate(): void;
  close(): void;
}

const unavailable = () => new Error("Windows private home is unavailable.");

function checkedPaths(value: unknown): {
  koedHome: string;
  desktopData: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw unavailable();
  const { koedHome, desktopData } = value as Record<string, unknown>;
  if (typeof koedHome !== "string" || typeof desktopData !== "string")
    throw unavailable();
  const valid = (path: string) =>
    /^[A-Za-z]:\\/.test(path) &&
    win32.isAbsolute(path) &&
    win32.normalize(path) === path &&
    !path.includes("\0");
  if (
    !valid(koedHome) ||
    !valid(desktopData) ||
    koedHome.toLowerCase() === desktopData.toLowerCase() ||
    win32.dirname(koedHome).toLowerCase() !==
      win32.dirname(desktopData).toLowerCase()
  )
    throw unavailable();
  return { koedHome, desktopData };
}

function openHome(
  binding: WindowsPrivateHomeBinding,
  mode: "fresh" | "existing"
): WindowsPrivateHomeLease {
  const scope = binding.open();
  try {
    const paths = checkedPaths(
      mode === "existing" ? scope.openExisting() : scope.createExclusive()
    );
    if (scope.revalidate() !== true) throw unavailable();
    let closed = false;
    return Object.freeze({
      ...paths,
      revalidate() {
        if (closed || scope.revalidate() !== true) throw unavailable();
      },
      close() {
        if (closed) return;
        closed = true;
        if (scope.close() !== undefined) throw unavailable();
      }
    });
  } catch (error) {
    try {
      if (scope.close() !== undefined) throw unavailable();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Windows home cleanup failed.",
        { cause: cleanup }
      );
    }
    throw error;
  }
}

export function createFreshIndependentWindowsHome(
  binding: WindowsPrivateHomeBinding
): WindowsPrivateHomeLease {
  return openHome(binding, "fresh");
}

export function reopenWindowsPrivateHome(
  binding: WindowsPrivateHomeBinding
): WindowsPrivateHomeLease {
  return openHome(binding, "existing");
}
