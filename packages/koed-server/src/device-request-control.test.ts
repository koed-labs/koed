import type { PdsApplicationSecretStore } from "@koed-labs/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDeviceRequestControl,
  prepareDeviceRequestCommand
} from "./device-request-control.js";
import { encryptPersonalDevicePairingMessage } from "./personal-device-request-crypto.js";

const reference = "pds-local-request-control";
const secretStore = (): PdsApplicationSecretStore => {
  const values = new Map<string, string>();
  return {
    get: (key) => values.get(key) ?? null,
    put: (key, value) => {
      values.set(key, value);
    },
    delete: (key) => {
      values.delete(key);
    }
  };
};

afterEach(() => vi.useRealTimers());

describe("device request control", () => {
  it("correlates each encrypted response to its request", () => {
    const store = secretStore();
    const control = createDeviceRequestControl(store);
    control.publish();
    const first = prepareDeviceRequestCommand(store, { action: "inspect" });
    const second = prepareDeviceRequestCommand(store, { action: "list" });
    expect(first.path).toBe(control.path);
    const received = control.accept(first.request);
    expect(received.value.action).toBe("inspect");
    const response = received.respond({ status: "ok", value: "synthetic" });
    expect(first.read(response)).toEqual({ status: "ok", value: "synthetic" });
    expect(() => second.read(response)).toThrow();
    expect(() => first.read(first.request)).toThrow();
  });

  it("rejects replay while permitting a distinct request", () => {
    const store = secretStore();
    const control = createDeviceRequestControl(store);
    control.publish();
    const first = prepareDeviceRequestCommand(store, { action: "inspect" });
    expect(control.accept(first.request).value.action).toBe("inspect");
    expect(() => control.accept(first.request)).toThrow();
    const next = prepareDeviceRequestCommand(store, { action: "inspect" });
    expect(control.accept(next.request).value.action).toBe("inspect");
  });

  it("enforces request expiry and rejects invalid expiration values", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const store = secretStore();
    const control = createDeviceRequestControl(store);
    control.publish();
    const valid = prepareDeviceRequestCommand(store, { action: "inspect" });
    vi.advanceTimersByTime(29_999);
    expect(control.accept(valid.request).value.action).toBe("inspect");
    const expired = prepareDeviceRequestCommand(store, { action: "inspect" });
    vi.advanceTimersByTime(30_000);
    expect(() => control.accept(expired.request)).toThrow();

    const session = JSON.parse(store.get(reference)!) as {
      invitationId: string;
      token: string;
    };
    for (const expires of [
      undefined,
      "later",
      Date.now(),
      Date.now() + 30_001,
      1.5
    ]) {
      const request = encryptPersonalDevicePairingMessage(
        { action: "inspect", expires },
        { ...session, direction: "request" }
      );
      expect(() => control.accept(request)).toThrow();
    }
  });

  it("rotates sessions without an old close removing the current publication", () => {
    const store = secretStore();
    const old = createDeviceRequestControl(store);
    old.publish();
    const oldCommand = prepareDeviceRequestCommand(store, {
      action: "inspect"
    });
    const current = createDeviceRequestControl(store);
    current.publish();
    const newCommand = prepareDeviceRequestCommand(store, { action: "list" });
    expect(newCommand.path).toBe(current.path);
    expect(current.path).not.toBe(old.path);
    expect(() => current.accept(oldCommand.request)).toThrow();
    old.close();
    expect(prepareDeviceRequestCommand(store, { action: "inspect" }).path).toBe(
      current.path
    );
    expect(current.accept(newCommand.request).value.action).toBe("list");
    current.close();
    expect(() =>
      prepareDeviceRequestCommand(store, { action: "inspect" })
    ).toThrow();
    current.close();
  });

  it.each([
    "not json",
    "null",
    "[]",
    "{}",
    JSON.stringify({
      invitationId: "12345678-1234-4234-8234-123456789abc",
      token: "invalid"
    }),
    JSON.stringify({ invitationId: "invalid", token: "a".repeat(43) })
  ])("rejects malformed published session %s without changing it", (value) => {
    const store = secretStore();
    store.put(reference, value);
    expect(() =>
      prepareDeviceRequestCommand(store, { action: "inspect" })
    ).toThrow();
    expect(store.get(reference)).toBe(value);
  });
});
