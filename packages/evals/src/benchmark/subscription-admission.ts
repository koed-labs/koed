import type { SubscriptionQuotaSignal } from "./subscription-quota.js";
import type { BenchmarkJob } from "./types.js";

function affectsKnownModel(
  job: BenchmarkJob,
  signal: SubscriptionQuotaSignal
): boolean {
  if (signal.provider !== "claude" || job.profile?.harness !== "claude")
    return true;
  if (
    job.sessions_by_harness &&
    (job.sessions_by_harness.claude !== job.model_sessions ||
      Object.entries(job.sessions_by_harness).some(
        ([harness, count]) => harness !== "claude" && count > 0
      ))
  )
    return true;
  return quotaAffectsModel(signal, job.profile.model);
}

export function quotaAffectsModel(
  signal: SubscriptionQuotaSignal,
  modelName: string | undefined
): boolean {
  if (signal.provider !== "claude" || modelName === undefined) return true;
  const windowModel =
    signal.scope === "seven_day_opus"
      ? "opus"
      : signal.scope === "seven_day_sonnet"
        ? "sonnet"
        : null;
  if (!windowModel) return true;
  const model = /(?:^|[/:])(?:claude-)?(opus|sonnet|haiku)(?:$|[-:.])/.exec(
    modelName.toLowerCase()
  )?.[1];
  return model === undefined || model === windowModel;
}

export function latestQuotaSignals(
  signals: SubscriptionQuotaSignal[]
): SubscriptionQuotaSignal[] {
  const latest = new Map<string, SubscriptionQuotaSignal>();
  for (const signal of signals) {
    if (
      signal.kind !== "subscription_window" &&
      signal.kind !== "subscription_exhausted"
    )
      continue;
    const key = JSON.stringify([
      signal.provider,
      signal.scope,
      signal.windowMinutes
    ]);
    const previous = latest.get(key);
    if (
      !previous ||
      Date.parse(signal.observedAt) >= Date.parse(previous.observedAt)
    )
      latest.set(key, signal);
  }
  return [...latest.values()];
}

/** Auth files are custody boundaries, not proof of independent account quotas. */
export function quotaBlocksJob(
  job: BenchmarkJob,
  signals: SubscriptionQuotaSignal[],
  reservePercent = 0
): SubscriptionQuotaSignal[] {
  if (!job.model_sessions) return [];
  return latestQuotaSignals(signals).filter((signal) => {
    const affected = job.sessions_by_harness
      ? (job.sessions_by_harness[signal.provider] ?? 0) > 0
      : !job.profile || job.profile.harness === signal.provider;
    return (
      affected &&
      affectsKnownModel(job, signal) &&
      (signal.kind === "subscription_exhausted" ||
        (signal.kind === "subscription_window" &&
          (signal.status === "exhausted" ||
            (signal.usedPercent !== null &&
              signal.usedPercent >= 100 - reservePercent))))
    );
  });
}

export function quotaResumeAllowed(
  signals: SubscriptionQuotaSignal[],
  acknowledgeUnknownReset: boolean,
  now = Date.now()
): boolean {
  return (
    signals.length > 0 &&
    signals.every((signal) =>
      signal.resetsAt === null
        ? acknowledgeUnknownReset
        : signal.resetsAt * 1000 <= now
    )
  );
}
