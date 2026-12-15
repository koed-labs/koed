import { describe, expect, it } from "vitest";
import { activateExplicitWindowsDesktopProfile } from "./windows-desktop-profile-activation-internal.js";
import type {
  WindowsPrivateHomeBinding,
  WindowsPrivateHomeScope
} from "./windows-private-home-internal.js";

function fixture() {
  const events: string[] = [];
  const state = {
    committed: false,
    partial: false,
    closes: 0,
    failClose: false,
    lock: true,
    userData: ""
  };
  const scope: WindowsPrivateHomeScope = {
    createExclusive: () => {
      events.push("create");
      if (state.committed || state.partial) throw new Error("collision");
      state.committed = true;
      return {
        koedHome: "C:\\fixture\\home",
        desktopData: "C:\\fixture\\desktop"
      };
    },
    openExisting: () => {
      events.push("reopen");
      if (!state.committed || state.partial) throw new Error("unverified");
      return {
        koedHome: "C:\\fixture\\home",
        desktopData: "C:\\fixture\\desktop"
      };
    },
    revalidate: () => {
      events.push("validate");
      return true;
    },
    close: () => {
      state.closes++;
      events.push("close");
      if (state.failClose) throw new Error("cleanup");
    }
  };
  const binding: WindowsPrivateHomeBinding = {
    rootAbsent: () => !state.committed && !state.partial,
    confirmProfileCreation: () => {
      events.push("confirm");
      return true;
    },
    open: () => {
      events.push("open");
      return scope;
    }
  };
  const input = {
    platform: "win32",
    request: { kind: "fresh-independent" as const, slot: "slot-1" },
    environment: {} as Record<string, string | undefined>,
    userDataOverride: "absent" as "absent" | "present" | "unverified",
    bindingForSlot: (_slot: string) => binding,
    app: {
      setPath(_name: "userData", path: string) {
        events.push("setPath");
        state.userData = path;
      },
      getPath(_name: "userData") {
        events.push("getPath");
        if (!state.userData) throw new Error("not configured");
        return state.userData;
      },
      requestSingleInstanceLock() {
        events.push("lock");
        return state.lock;
      },
      releaseSingleInstanceLock() {
        events.push("release");
      }
    }
  };
  return { input, state, events, scope, binding };
}

describe("interactive Windows Desktop activation", () => {
  const request = { kind: "launch-independent", slot: "slot-1" } as const;
  const launch = (f: ReturnType<typeof fixture>) =>
    activateExplicitWindowsDesktopProfile({ ...f.input, request });

  it("asks before creating, then reopens the committed profile without asking again", () => {
    const f = fixture();
    const fresh = launch(f);
    if (fresh.kind !== "activated") throw new Error("expected activation");
    expect(f.events.slice(0, 3)).toEqual(["confirm", "open", "create"]);
    fresh.close();
    f.events.length = 0;
    const existing = launch(f);
    if (existing.kind !== "activated") throw new Error("expected activation");
    expect(f.events.slice(0, 2)).toEqual(["open", "reopen"]);
    expect(existing.environment.KOED_HOME).toBe(fresh.environment.KOED_HOME);
    existing.close();
  });
  it("cancels before opening a scope or configuring Electron", () => {
    const f = fixture();
    f.binding.confirmProfileCreation = () => false;
    expect(launch(f)).toEqual({ kind: "cancelled" });
    expect(f.events).toEqual([]);
    expect(f.state.committed).toBe(false);
  });
  it("propagates unknown root state and incomplete setup without offering creation", () => {
    const f = fixture();
    f.state.partial = true;
    expect(() => launch(f)).toThrow("unverified");
    expect(f.events).toEqual(["open", "reopen", "close"]);
    f.events.length = 0;
    f.binding.rootAbsent = () => {
      throw new Error("unavailable");
    };
    expect(() => launch(f)).toThrow("unavailable");
    expect(f.events).toEqual([]);
  });
  it("preserves a profile created by another instance while confirmation was open", () => {
    const f = fixture();
    f.binding.confirmProfileCreation = () => {
      f.state.committed = true;
      return true;
    };
    expect(() => launch(f)).toThrow("collision");
    expect(f.events).toEqual(["open", "create", "close"]);
    expect(f.state.committed).toBe(true);
  });
});

describe("explicit Windows Desktop activation", () => {
  it("sets userData before reading it or acquiring the instance lock", () => {
    const f = fixture();
    const result = activateExplicitWindowsDesktopProfile(f.input);
    expect(result.kind).toBe("activated");
    if (result.kind !== "activated") throw new Error("expected activation");
    expect(f.events.indexOf("setPath")).toBeLessThan(
      f.events.indexOf("getPath")
    );
    expect(f.events.indexOf("getPath")).toBeLessThan(f.events.indexOf("lock"));
    expect(result.environment.KOED_HOME).toBe("C:\\fixture\\home");
    expect(f.input.environment).toEqual({});
    expect(f.state.closes).toBe(0);
    expect(result.userDataPath).toBe(f.state.userData);
    result.close();
    result.close();
    expect(f.events.slice(-2)).toEqual(["release", "close"]);
    expect(f.state.closes).toBe(1);
  });
  it("preserves explicit paths without opening or touching Electron", () => {
    for (const [environment, userDataOverride] of [
      [{ KOED_HOME: "C:\\existing" }, "absent"],
      [{ KOED_HOME: "" }, "absent"],
      [{ Koed_Home: "C:\\existing" }, "absent"],
      [{ KOED_ALLOW_MULTIPLE_INSTANCES: "1" }, "absent"],
      [{ Koed_Allow_Multiple_Instances: "1" }, "absent"],
      [{}, "present"],
      [{}, "unverified"]
    ] as const) {
      const f = fixture();
      expect(
        activateExplicitWindowsDesktopProfile({
          ...f.input,
          environment,
          userDataOverride
        })
      ).toEqual({ kind: "preserve-existing" });
      expect(f.events).toEqual([]);
    }
  });
  it("preserves a configured home discovered in the environment snapshot", () => {
    const f = fixture();
    let checks = 0;
    const environment = new Proxy(
      { KOED_HOME: "C:\\existing" },
      {
        ownKeys(target) {
          if (checks++ === 0) return [];
          return Reflect.ownKeys(target);
        }
      }
    );
    expect(
      activateExplicitWindowsDesktopProfile({ ...f.input, environment })
    ).toEqual({ kind: "preserve-existing" });
    expect(f.events).toEqual([]);
  });
  it("preserves a non-enumerable mixed-case explicit home", () => {
    const f = fixture();
    const environment = Object.defineProperty({}, "Koed_Home", {
      value: "C:\\existing"
    });
    expect(
      activateExplicitWindowsDesktopProfile({ ...f.input, environment })
    ).toEqual({ kind: "preserve-existing" });
    expect(f.events).toEqual([]);
  });
  it("reopens only an existing committed profile and never creates on reopen", () => {
    const f = fixture();
    const request = { kind: "reopen-independent" as const, slot: "slot-1" };
    expect(() =>
      activateExplicitWindowsDesktopProfile({ ...f.input, request })
    ).toThrow("unverified");
    expect(f.state.committed).toBe(false);
    expect(f.events).not.toContain("setPath");
    f.state.committed = true;
    const result = activateExplicitWindowsDesktopProfile({
      ...f.input,
      request
    });
    expect(result.kind).toBe("activated");
    if (result.kind === "activated") result.close();
    expect(f.events).not.toContain("create");
  });
  it("preserves collisions and partial roots without touching Electron", () => {
    for (const mode of ["committed", "partial"] as const) {
      const f = fixture();
      f.state[mode] = true;
      expect(() => activateExplicitWindowsDesktopProfile(f.input)).toThrow(
        "collision"
      );
      expect(f.state[mode]).toBe(true);
      expect(f.state.closes).toBe(1);
      expect(f.events).not.toContain("setPath");
    }
  });
  it("preserves a partial fresh creation without attempting reopen or cleanup of data", () => {
    const f = fixture();
    f.scope.createExclusive = () => {
      f.state.partial = true;
      throw new Error("interrupted creation");
    };
    expect(() => activateExplicitWindowsDesktopProfile(f.input)).toThrow(
      "interrupted creation"
    );
    expect(f.state.partial).toBe(true);
    expect(f.state.closes).toBe(1);
    expect(f.events).not.toContain("reopen");
    expect(f.events).not.toContain("setPath");
  });
  it("closes the lease on secondary instance and requires caller exit", () => {
    const f = fixture();
    f.state.lock = false;
    expect(activateExplicitWindowsDesktopProfile(f.input)).toEqual({
      kind: "secondary"
    });
    expect(f.state.committed).toBe(true);
    expect(f.state.closes).toBe(1);
  });
  it("preserves operation and cleanup errors when setting the path fails", () => {
    const f = fixture();
    f.state.failClose = true;
    f.input.app.setPath = () => {
      throw new Error("setPath");
    };
    try {
      activateExplicitWindowsDesktopProfile(f.input);
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect(
        (error as AggregateError).errors.map((item: Error) => item.message)
      ).toEqual(["setPath", "cleanup"]);
    }
    expect(f.events).not.toContain("lock");
    expect(f.state.committed).toBe(true);
  });
  it("rejects path substitution without acquiring the lock", () => {
    const f = fixture();
    f.input.app.getPath = () => "C:\\other";
    expect(() => activateExplicitWindowsDesktopProfile(f.input)).toThrow(
      /unverified/
    );
    expect(f.events).not.toContain("lock");
    expect(f.state.closes).toBe(1);
  });
  it("releases an acquired instance lock when final validation fails", () => {
    const f = fixture();
    let checks = 0;
    f.scope.revalidate = () => ++checks < 3;
    expect(() => activateExplicitWindowsDesktopProfile(f.input)).toThrow(
      /unavailable/
    );
    expect(f.events.indexOf("release")).toBeGreaterThan(
      f.events.indexOf("lock")
    );
    expect(f.events.indexOf("release")).toBeLessThan(f.events.indexOf("close"));
    expect(f.state.closes).toBe(1);
  });
  it("closes the home even when releasing the Electron lock fails", () => {
    const f = fixture();
    f.input.app.releaseSingleInstanceLock = () => {
      throw new Error("release");
    };
    const result = activateExplicitWindowsDesktopProfile(f.input);
    if (result.kind !== "activated") throw new Error("expected activation");
    f.state.failClose = true;
    expect(result.close).toThrow(
      expect.objectContaining({
        errors: [new Error("release"), new Error("cleanup")]
      })
    );
    expect(f.state.closes).toBe(1);
  });
  it("reports validation, lock release and lease cleanup failures together", () => {
    const f = fixture();
    let checks = 0;
    f.scope.revalidate = () => ++checks < 3;
    f.input.app.releaseSingleInstanceLock = () => {
      throw new Error("release");
    };
    f.state.failClose = true;
    try {
      activateExplicitWindowsDesktopProfile(f.input);
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect(
        (error as AggregateError).errors.map((item: Error) => item.message)
      ).toEqual(["Windows private home is unavailable.", "release", "cleanup"]);
    }
  });
});
