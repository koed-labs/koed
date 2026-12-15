import {
  createFreshIndependentWindowsHome,
  reopenWindowsPrivateHome,
  type WindowsPrivateHomeBinding
} from "./windows-private-home-internal.js";

// Run before Electron reads userData or requests its lock. An activated
// profile owns both the lock and the open home until Desktop quits.
export function activateExplicitWindowsDesktopProfile(input: {
  platform: string;
  request: {
    readonly kind:
      | "fresh-independent"
      | "reopen-independent"
      | "launch-independent";
    readonly slot: string;
  };
  environment: Readonly<Record<string, string | undefined>>;
  userDataOverride: "absent" | "present" | "unverified";
  bindingForSlot: (slot: string) => WindowsPrivateHomeBinding;
  app: {
    setPath(name: "userData", value: string): void;
    getPath(name: "userData"): string;
    requestSingleInstanceLock(): boolean;
    releaseSingleInstanceLock(): void;
  };
}):
  | { readonly kind: "preserve-existing" }
  | { readonly kind: "secondary" }
  | { readonly kind: "cancelled" }
  | {
      readonly kind: "activated";
      readonly environment: Readonly<Record<string, string | undefined>>;
      readonly userDataPath: string;
      close(): void;
    } {
  if (
    input.platform !== "win32" ||
    Object.getOwnPropertyNames(input.environment).some(
      (key) =>
        key.toUpperCase() === "KOED_HOME" ||
        (key.toUpperCase() === "KOED_ALLOW_MULTIPLE_INSTANCES" &&
          input.environment[key] === "1")
    ) ||
    input.userDataOverride !== "absent"
  )
    return { kind: "preserve-existing" };
  if (
    (input.request.kind !== "fresh-independent" &&
      input.request.kind !== "launch-independent" &&
      input.request.kind !== "reopen-independent") ||
    !/^[a-z0-9-]{1,32}$/.test(input.request.slot)
  )
    throw new Error("Invalid explicit Windows profile request.");
  const environment = { ...input.environment };
  if (
    Object.getOwnPropertyNames(environment).some(
      (key) => key.toUpperCase() === "KOED_HOME"
    )
  )
    return { kind: "preserve-existing" };
  const binding = input.bindingForSlot(input.request.slot);
  let fresh = input.request.kind === "fresh-independent";
  if (input.request.kind === "launch-independent") {
    const absent = binding.rootAbsent?.();
    if (typeof absent !== "boolean")
      throw new Error("Unknown Windows profile state.");
    if (absent) {
      const consent = binding.confirmProfileCreation?.();
      if (consent === false) return { kind: "cancelled" };
      if (consent !== true)
        throw new Error("Profile confirmation unavailable.");
      fresh = true;
    }
  }
  // A competing launch may have created the profile while the dialog was open.
  // Creation stays exclusive; neither failure is a reason to try the other mode.
  const lease = fresh
    ? createFreshIndependentWindowsHome(binding)
    : reopenWindowsPrivateHome(binding);
  let acquired = false;
  let closed = false;
  function release(): unknown[] {
    if (closed) return [];
    closed = true;
    const failures: unknown[] = [];
    if (acquired) {
      try {
        if (input.app.releaseSingleInstanceLock() !== undefined)
          throw new Error("Invalid Electron lock release result.");
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      lease.close();
    } catch (error) {
      failures.push(error);
    }
    return failures;
  }
  function close() {
    const failures = release();
    if (failures.length)
      throw new AggregateError(failures, "Windows Desktop cleanup failed.");
  }
  try {
    lease.revalidate();
    if (input.app.setPath("userData", lease.desktopData) !== undefined)
      throw new Error("Invalid Electron userData result.");
    if (input.app.getPath("userData") !== lease.desktopData)
      throw new Error("Electron userData path is unverified.");
    const locked = input.app.requestSingleInstanceLock();
    if (typeof locked !== "boolean")
      throw new Error("Invalid Electron instance lock result.");
    if (!locked) {
      close();
      return { kind: "secondary" } as const;
    }
    acquired = true;
    lease.revalidate();
    return {
      kind: "activated" as const,
      environment: Object.freeze({ ...environment, KOED_HOME: lease.koedHome }),
      userDataPath: lease.desktopData,
      close
    };
  } catch (error) {
    const cleanup = release();
    if (cleanup.length)
      throw new AggregateError(
        [error, ...cleanup],
        "Windows profile activation and cleanup failed.",
        { cause: error }
      );
    throw error;
  }
}
