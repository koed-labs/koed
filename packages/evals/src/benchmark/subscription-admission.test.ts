import { describe, expect, it } from "vitest";
import {
  quotaBlocksJob,
  quotaResumeAllowed
} from "./subscription-admission.js";
import type { SubscriptionQuotaSignal } from "./subscription-quota.js";
import type { BenchmarkJob } from "./types.js";

const signal: SubscriptionQuotaSignal = {
  provider: "codex",
  source: "codex_account_rate_limits",
  kind: "subscription_window",
  scope: "five_hour",
  status: "available",
  usedPercent: 92,
  resetsAt: 200,
  windowMinutes: 300,
  observedAt: "2026-10-26T00:00:00Z"
};
const job = {
  model_sessions: 1,
  sessions_by_harness: { codex: 1 }
} as BenchmarkJob;

describe("subscription admission", () => {
  it("limits known Claude model windows to the affected coding model", () => {
    const opus = {
      ...signal,
      provider: "claude" as const,
      scope: "seven_day_opus",
      status: "exhausted" as const,
      usedPercent: 100
    };
    const claude = {
      ...job,
      sessions_by_harness: { claude: 1 },
      profile: { harness: "claude" as const, model: "claude-sonnet-4-6" }
    };
    expect(quotaBlocksJob(claude, [opus])).toEqual([]);
    expect(
      quotaBlocksJob(
        { ...claude, profile: { ...claude.profile, model: "haiku" } },
        [opus]
      )
    ).toEqual([]);
    expect(
      quotaBlocksJob(
        {
          ...claude,
          profile: { ...claude.profile, model: "anthropic/claude-opus-4-6" }
        },
        [opus]
      )
    ).toEqual([opus]);
    expect(
      quotaBlocksJob(
        { ...claude, profile: { ...claude.profile, model: "custom-alias" } },
        [opus]
      )
    ).toEqual([opus]);
    expect(
      quotaBlocksJob(
        {
          ...claude,
          model_sessions: 2,
          sessions_by_harness: { claude: 1, codex: 1 }
        },
        [opus]
      )
    ).toEqual([opus]);
    expect(quotaBlocksJob({ ...claude, profile: undefined }, [opus])).toEqual([
      opus
    ]);
    expect(
      quotaBlocksJob(claude, [{ ...opus, scope: "seven_day_sonnet" }])
    ).toHaveLength(1);
    expect(
      quotaBlocksJob(claude, [{ ...opus, scope: "seven_day" }])
    ).toHaveLength(1);
  });
  it("reserves shared provider capacity without blocking unrelated harnesses", () => {
    expect(quotaBlocksJob(job, [signal], 10)).toEqual([signal]);
    expect(quotaBlocksJob(job, [signal], 5)).toEqual([]);
    expect(
      quotaBlocksJob(
        { ...job, sessions_by_harness: { claude: 1 } },
        [signal],
        10
      )
    ).toEqual([]);
    expect(quotaBlocksJob({ ...job, model_sessions: 0 }, [signal], 10)).toEqual(
      []
    );
  });
  it("does not confuse transient limits or authentication with exhausted subscription", () => {
    for (const kind of [
      "transient_rate_limit",
      "authentication_error",
      "billing_error"
    ] as const)
      expect(
        quotaBlocksJob(
          job,
          [{ ...signal, kind, status: "exhausted", usedPercent: 100 }],
          10
        )
      ).toEqual([]);
  });
  it("never acknowledges away a known future deadline", () => {
    expect(quotaResumeAllowed([signal], true, 199_000)).toBe(false);
    expect(quotaResumeAllowed([signal], false, 200_000)).toBe(true);
    expect(quotaResumeAllowed([{ ...signal, resetsAt: null }], false)).toBe(
      false
    );
    expect(quotaResumeAllowed([{ ...signal, resetsAt: null }], true)).toBe(
      true
    );
    expect(quotaResumeAllowed([], true)).toBe(false);
  });
  it("replaces refreshed windows without dropping other sparse window observations", () => {
    const exhausted = {
      ...signal,
      status: "exhausted" as const,
      usedPercent: 100
    };
    const refreshed = {
      ...signal,
      usedPercent: 5,
      observedAt: "2026-10-26T01:00:00Z"
    };
    const weekly = { ...exhausted, scope: "weekly", windowMinutes: 10080 };
    expect(quotaBlocksJob(job, [exhausted, refreshed], 10)).toEqual([]);
    expect(quotaBlocksJob(job, [exhausted, weekly, refreshed], 10)).toEqual([
      weekly
    ]);
    expect(quotaBlocksJob(job, [refreshed, exhausted], 10)).toEqual([]);
  });
});
