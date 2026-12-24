import { randomUUID } from "node:crypto";
import { open, rename } from "node:fs/promises";
import path from "node:path";
import {
  isSubscriptionExhausted,
  parseSubscriptionQuotaEvidence,
  type SubscriptionQuotaSignal
} from "../benchmark/subscription-quota.js";
import {
  assertNoSymlinkComponents,
  readJsonArtifact,
  writeTextArtifactAtomic
} from "./artifacts.js";

export const SUBSCRIPTION_PAUSE_PATH = "subscription-pause.json";

export const subscriptionReservePercent = (): number => {
  const value = Number(
    process.env.KOED_BENCHMARK_SUBSCRIPTION_RESERVE_PERCENT ?? "0"
  );
  if (!Number.isFinite(value) || value < 0 || value >= 100)
    throw new Error("Invalid subscription reserve percent");
  return value;
};

export const isSubscriptionAdmissionBlocked = (
  signal: SubscriptionQuotaSignal,
  reservePercent = subscriptionReservePercent()
): boolean =>
  isSubscriptionExhausted(signal) ||
  (signal.kind === "subscription_window" &&
    signal.usedPercent !== null &&
    signal.usedPercent >= 100 - reservePercent);

export class SubscriptionQuotaExhaustedError extends Error {
  constructor(readonly signal: SubscriptionQuotaSignal) {
    super(
      `${isSubscriptionExhausted(signal) ? "Subscription quota exhausted" : "Subscription reserve reached"}; campaign paused until reset or explicit Operator acknowledgement`
    );
    this.name = "SubscriptionQuotaExhaustedError";
  }
}

export const subscriptionQuotaSignalFromError = (
  error: unknown
): SubscriptionQuotaSignal | undefined => {
  const seen = new Set<object>();
  const visit = (value: unknown): SubscriptionQuotaSignal | undefined => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (value instanceof SubscriptionQuotaExhaustedError) return value.signal;
    if (value instanceof AggregateError) {
      for (const nested of value.errors) {
        const signal = visit(nested);
        if (signal) return signal;
      }
    }
    return visit((value as { cause?: unknown }).cause);
  };
  return visit(error);
};

export interface SubscriptionPause {
  schemaVersion: "koed-subscription-pause-v1";
  signal: SubscriptionQuotaSignal;
  pausedAt: string;
  reason?: "subscription_exhausted" | "subscription_reserve";
  reservePercent?: number;
}

export const writeSubscriptionPause = async (
  runRoot: string,
  signal: SubscriptionQuotaSignal
): Promise<void> => {
  const eventPath = `subscription-pauses/${randomUUID()}.json`;
  const contents = `${JSON.stringify({
    schemaVersion: "koed-subscription-pause-v1",
    signal,
    pausedAt: new Date().toISOString(),
    reason: isSubscriptionExhausted(signal)
      ? "subscription_exhausted"
      : "subscription_reserve",
    reservePercent: subscriptionReservePercent()
  } satisfies SubscriptionPause)}\n`;
  await writeTextArtifactAtomic(runRoot, eventPath, contents);
  const temporary = `.subscription-pause-${randomUUID()}.json`;
  await writeTextArtifactAtomic(runRoot, temporary, contents);
  await assertNoSymlinkComponents(runRoot, runRoot);
  await rename(
    path.join(runRoot, temporary),
    path.join(runRoot, SUBSCRIPTION_PAUSE_PATH)
  );
  const directory = await open(runRoot, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  if (process.env.KOED_BENCHMARK_PROGRESS === "1")
    process.stdout.write(
      `KOED_BENCHMARK_QUOTA ${JSON.stringify({ schema_version: "koed-subscription-quota-v1", signals: [signal] })}\n`
    );
};

export const readSubscriptionPause = async (
  runRoot: string
): Promise<SubscriptionPause | null> => {
  let value: SubscriptionPause;
  try {
    value = await readJsonArtifact<SubscriptionPause>(
      runRoot,
      SUBSCRIPTION_PAUSE_PATH
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const signals = parseSubscriptionQuotaEvidence({
    schema_version: "koed-subscription-quota-v1",
    signals: [value.signal]
  });
  if (
    value.schemaVersion !== "koed-subscription-pause-v1" ||
    !Number.isFinite(Date.parse(value.pausedAt)) ||
    signals.length !== 1 ||
    !(
      isSubscriptionExhausted(signals[0]!) ||
      (value.reason === "subscription_reserve" &&
        typeof value.reservePercent === "number" &&
        value.reservePercent > 0 &&
        value.reservePercent < 100 &&
        isSubscriptionAdmissionBlocked(signals[0]!, value.reservePercent))
    )
  )
    throw new Error("Invalid subscription pause marker");
  return {
    schemaVersion: "koed-subscription-pause-v1",
    signal: signals[0]!,
    pausedAt: value.pausedAt,
    ...(value.reason ? { reason: value.reason } : {}),
    ...(value.reservePercent !== undefined
      ? { reservePercent: value.reservePercent }
      : {})
  };
};

export const assertSubscriptionPauseResumable = async (
  runRoot: string,
  options: { now?: number; acknowledgeUnknownReset?: boolean } = {}
): Promise<void> => {
  const pause = await readSubscriptionPause(runRoot);
  if (!pause) return;
  if (
    pause.signal.resetsAt !== null &&
    pause.signal.resetsAt <= (options.now ?? Date.now()) / 1000
  )
    return;
  if (
    pause.signal.resetsAt === null &&
    options.acknowledgeUnknownReset === true
  )
    return;
  throw new SubscriptionQuotaExhaustedError(pause.signal);
};
