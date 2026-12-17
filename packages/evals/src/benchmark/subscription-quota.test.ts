import { expect, it } from "vitest";
import {
  isSubscriptionExhausted,
  parseSubscriptionQuotaEvent,
  parseSubscriptionQuotaEvidence,
  parseSubscriptionQuotaOutput
} from "./subscription-quota.js";

const observedAt = "2026-10-26T12:00:00.000Z";

it("retains Codex account windows independently, including model and weekly resets", () => {
  const signals = parseSubscriptionQuotaEvent(
    "codex",
    {
      result: {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: {
              usedPercent: 35,
              resetsAt: 1793000000,
              windowDurationMins: 300
            },
            secondary: {
              usedPercent: 100,
              resetsAt: 1793500000,
              windowDurationMins: 10080
            },
            email: "private@example.com",
            credits: { balance: "private" }
          },
          model: {
            limitId: "gpt-6",
            primary: {
              usedPercent: 70,
              resetsAt: null,
              windowDurationMins: 300
            }
          }
        }
      }
    },
    observedAt
  );
  expect(signals).toHaveLength(3);
  expect(signals[1]).toMatchObject({
    kind: "subscription_window",
    scope: "codex:secondary",
    status: "exhausted",
    resetsAt: 1793500000,
    windowMinutes: 10080
  });
  expect(signals[2]).toMatchObject({ scope: "gpt-6:primary", resetsAt: null });
  expect(isSubscriptionExhausted(signals[1]!)).toBe(true);
  expect(JSON.stringify(signals)).not.toContain("private");
});

it.each(["allowed", "allowed_warning"])(
  "keeps Claude %s utilization snapshots separate from request rejection",
  (status) => {
    const [signal] = parseSubscriptionQuotaEvent(
      "claude",
      {
        type: "rate_limit_event",
        rate_limit_info: {
          status,
          utilization: 1.01,
          rateLimitType: "five_hour"
        }
      },
      observedAt
    );
    expect(signal).toMatchObject({
      kind: "subscription_window",
      usedPercent: 101
    });
  }
);

it("retains structured Claude fraction utilization, scope and reset without retaining grants", () => {
  const [signal] = parseSubscriptionQuotaEvent(
    "claude",
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "seven_day_opus",
        utilization: 1,
        resetsAt: 1793500000,
        oauth_token: "secret"
      },
      session_id: "private"
    },
    observedAt
  );
  expect(signal).toEqual({
    provider: "claude",
    source: "claude_rate_limit_event",
    kind: "subscription_exhausted",
    scope: "seven_day_opus",
    status: "exhausted",
    usedPercent: 100,
    resetsAt: 1793500000,
    windowMinutes: 10080,
    observedAt
  });
});

it.each(["codex", "claude"] as const)(
  "keeps %s auth, transient throttling and unknown-reset exhaustion distinct",
  (provider) => {
    expect(
      parseSubscriptionQuotaEvent(
        provider,
        { type: "error", message: "429 Too many requests" },
        observedAt
      )[0]
    ).toMatchObject({
      kind: "transient_rate_limit",
      status: "unknown",
      resetsAt: null
    });
    expect(
      parseSubscriptionQuotaEvent(
        provider,
        { type: "error", message: "token expired; usage limit reached" },
        observedAt
      )[0]
    ).toMatchObject({ kind: "authentication_error", resetsAt: null });
    expect(
      parseSubscriptionQuotaEvent(
        provider,
        {
          type: "error",
          message: "You've hit your usage limit. Try again tomorrow"
        },
        observedAt
      )[0]
    ).toMatchObject({ kind: "subscription_exhausted", resetsAt: null });
    expect(
      parseSubscriptionQuotaEvent(
        provider,
        {
          type: "assistant",
          message: { content: [{ text: "usage limit reached" }] }
        },
        observedAt
      )
    ).toEqual([]);
  }
);

it("handles partial/unknown quota data without guessing resets or inspecting arbitrary bodies", () => {
  expect(
    parseSubscriptionQuotaOutput(
      "codex",
      `broken\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "usage limit reached" } })}`,
      observedAt
    )
  ).toEqual([]);
  expect(
    parseSubscriptionQuotaEvent(
      "claude",
      {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: "tomorrow",
          utilization: null
        }
      },
      observedAt
    )[0]
  ).toMatchObject({ resetsAt: null, usedPercent: null, scope: null });
  expect(
    parseSubscriptionQuotaEvent(
      "codex",
      {
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            primary: null,
            secondary: { usedPercent: 100, resetsAt: null }
          }
        }
      },
      observedAt
    )
  ).toHaveLength(1);
});

it("validates durable evidence and only returns allowlisted fields", () => {
  const signals = parseSubscriptionQuotaEvent(
    "claude",
    { type: "assistant", error: "authentication_failed" },
    observedAt
  );
  expect(
    parseSubscriptionQuotaEvidence({
      schema_version: "koed-subscription-quota-v1",
      signals: signals.map((signal) => ({ ...signal, credential: "private" }))
    })
  ).toEqual(signals);
  expect(() =>
    parseSubscriptionQuotaEvidence({
      schema_version: "koed-subscription-quota-v1",
      signals: [{ ...signals[0], resetsAt: -1 }]
    })
  ).toThrow("Invalid subscription quota signal");
  expect(() => parseSubscriptionQuotaEvidence({ signals })).toThrow(
    "Invalid subscription quota evidence"
  );
  expect(() =>
    parseSubscriptionQuotaEvidence({
      schema_version: "koed-subscription-quota-v1",
      signals: [{ ...signals[0], resetsAt: 8_640_000_000_001 }]
    })
  ).toThrow("Invalid subscription quota signal");
});
