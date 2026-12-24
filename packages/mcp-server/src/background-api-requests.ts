import { setTimeout as delay } from "node:timers/promises";

// One runtime-owned scheduler is shared by capture, import and background
// synthesis services. It never holds the interactive Memory Answer client.
// Independent API quotas have separate queues so cooldowns cannot block peers.
export class BackgroundApiRequestScheduler {
  private readonly queues = {
    background: { tail: Promise.resolve(), nextRequestAt: 0 },
    sourceJournal: { tail: Promise.resolve(), nextRequestAt: 0 }
  };
  private readonly controller = new AbortController();

  async run<T>(
    request: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
    spacingMs = 100,
    quota: "background" | "sourceJournal" = "background"
  ): Promise<T> {
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, this.controller.signal])
      : this.controller.signal;
    const lane = this.queues[quota];
    const pending = lane.tail.then(async () => {
      signal.throwIfAborted();
      const waitMs = lane.nextRequestAt - Date.now();
      if (waitMs > 0) await delay(waitMs, undefined, { signal });
      signal.throwIfAborted();
      lane.nextRequestAt = Date.now() + spacingMs;
      try {
        return await request(signal);
      } catch (error) {
        const failure = error as { status?: number; retryAfterMs?: number };
        if (failure?.status === 429) {
          const retryAfterMs = failure.retryAfterMs;
          const cooldown =
            typeof retryAfterMs === "number" &&
            Number.isSafeInteger(retryAfterMs) &&
            retryAfterMs > 0
              ? Math.min(300_000, retryAfterMs)
              : 60_000;
          lane.nextRequestAt = Math.max(
            lane.nextRequestAt,
            Date.now() + cooldown
          );
        }
        throw error;
      }
    });
    lane.tail = pending.then(
      () => undefined,
      () => undefined
    );
    return pending;
  }

  close(): void {
    this.controller.abort(new Error("Background memory requests stopped"));
  }
}
