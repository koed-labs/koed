export type FloatingKinDestination =
  | { kind: "ai-models" }
  | { kind: "summary-settings" }
  | { kind: "conversation"; sessionId: string }
  | { kind: "recall"; taskId: string; scope: string };

export function createFloatingKinNavigation() {
  const pending = new Map<
    FloatingKinDestination["kind"],
    { destination: FloatingKinDestination; deliveryId?: number }
  >();
  let nextDeliveryId = 0;

  return {
    request(destination: FloatingKinDestination): void {
      pending.set(destination.kind, { destination });
    },
    deliver(
      send: (destination: FloatingKinDestination, id: number) => void
    ): void {
      for (const request of pending.values()) {
        if (request.deliveryId !== undefined) continue;
        const id = ++nextDeliveryId;
        send(request.destination, id);
        request.deliveryId = id;
      }
    },
    acknowledge(id: number): void {
      for (const [kind, request] of pending) {
        if (request.deliveryId === id) pending.delete(kind);
      }
    },
    resetDelivery(): void {
      for (const request of pending.values()) delete request.deliveryId;
    },
    clear(): void {
      pending.clear();
    }
  };
}
