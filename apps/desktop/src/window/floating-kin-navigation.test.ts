import { describe, expect, it, vi } from "vitest";
import { createFloatingKinNavigation } from "./floating-kin-navigation.js";

describe("Floating Kin navigation", () => {
  it.each([
    { kind: "conversation", sessionId: "conversation" },
    { kind: "ai-models" },
    { kind: "summary-settings" }
  ] as const)(
    "replays a pending $kind destination after renderer replacement",
    (destination) => {
      const navigation = createFloatingKinNavigation();
      const send = vi.fn();
      navigation.request(destination);
      navigation.deliver(send);
      navigation.deliver(send);
      expect(send).toHaveBeenCalledExactlyOnceWith(destination, 1);

      navigation.resetDelivery();
      navigation.deliver(send);
      expect(send).toHaveBeenLastCalledWith(destination, 2);
      navigation.acknowledge(1);
      navigation.resetDelivery();
      navigation.deliver(send);
      expect(send).toHaveBeenLastCalledWith(destination, 3);

      navigation.acknowledge(3);
      navigation.resetDelivery();
      navigation.deliver(send);
      expect(send).toHaveBeenCalledTimes(3);
    }
  );

  it("uses the latest Conversation request and clears pending requests when the account changes", () => {
    const navigation = createFloatingKinNavigation();
    const send = vi.fn();
    navigation.request({ kind: "conversation", sessionId: "first" });
    navigation.deliver(send);
    navigation.request({ kind: "conversation", sessionId: "second" });
    navigation.acknowledge(1);
    navigation.deliver(send);
    expect(send).toHaveBeenLastCalledWith(
      { kind: "conversation", sessionId: "second" },
      2
    );

    navigation.clear();
    navigation.resetDelivery();
    navigation.deliver(send);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
