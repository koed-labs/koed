export type SubscriptionQuotaProvider = "codex" | "claude";

export interface SubscriptionQuotaSignal {
  provider: SubscriptionQuotaProvider;
  source:
    | "codex_account_rate_limits"
    | "claude_rate_limit_event"
    | "native_error";
  kind:
    | "subscription_window"
    | "subscription_exhausted"
    | "transient_rate_limit"
    | "authentication_error"
    | "billing_error";
  scope: string | null;
  status: "available" | "warning" | "exhausted" | "unknown";
  usedPercent: number | null;
  /** Provider-reported Unix seconds, never an inferred retry time. */
  resetsAt: number | null;
  windowMinutes: number | null;
  observedAt: string;
}

export interface SubscriptionQuotaEvidence {
  schema_version: "koed-subscription-quota-v1";
  signals: SubscriptionQuotaSignal[];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function reset(value: unknown): number | null {
  const result = number(value);
  return result !== null &&
    Number.isSafeInteger(result) &&
    result > 0 &&
    result <= 8_640_000_000_000
    ? result
    : null;
}

// Never retain provider error messages, account IDs, URLs or credential fields.
export function parseSubscriptionQuotaEvent(
  provider: SubscriptionQuotaProvider,
  value: unknown,
  observedAt = new Date().toISOString()
): SubscriptionQuotaSignal[] {
  const event = record(value);
  const base = {
    provider,
    scope: null,
    usedPercent: null,
    resetsAt: null,
    windowMinutes: null,
    observedAt
  };
  if (provider === "claude" && event.type === "rate_limit_event") {
    const info = record(event.rate_limit_info);
    if (
      !["allowed", "allowed_warning", "rejected"].includes(String(info.status))
    )
      return [];
    const scopes = [
      "five_hour",
      "seven_day",
      "seven_day_opus",
      "seven_day_sonnet",
      "seven_day_overage_included",
      "overage"
    ];
    const scope = scopes.includes(String(info.rateLimitType))
      ? String(info.rateLimitType)
      : null;
    const used = number(info.utilization);
    return [
      {
        ...base,
        source: "claude_rate_limit_event",
        kind:
          info.status === "rejected"
            ? "subscription_exhausted"
            : "subscription_window",
        scope,
        status:
          info.status === "rejected"
            ? "exhausted"
            : info.status === "allowed_warning"
              ? "warning"
              : "available",
        usedPercent: used === null ? null : number(used * 100),
        resetsAt: reset(info.resetsAt),
        windowMinutes:
          scope === "five_hour"
            ? 300
            : scope?.startsWith("seven_day")
              ? 10080
              : null
      }
    ];
  }
  if (provider === "codex") {
    const payload =
      event.method === "account/rateLimits/updated"
        ? record(event.params)
        : record(event.result ?? event);
    const snapshots = record(payload.rateLimitsByLimitId);
    const entries = Object.keys(snapshots).length
      ? Object.values(snapshots)
      : payload.rateLimits
        ? [payload.rateLimits]
        : [];
    const signals: SubscriptionQuotaSignal[] = [];
    for (const entry of entries) {
      const snapshot = record(entry);
      const snapshotStart = signals.length;
      // Known opaque quota aliases are useful, but arbitrary provider strings are not public evidence.
      const alias =
        typeof snapshot.limitId === "string" &&
        /^[a-zA-Z0-9_.-]{1,80}$/.test(snapshot.limitId)
          ? snapshot.limitId
          : null;
      for (const name of ["primary", "secondary"] as const) {
        const window = record(snapshot[name]);
        const used = number(window.usedPercent);
        if (used === null) continue;
        signals.push({
          ...base,
          source: "codex_account_rate_limits",
          kind: "subscription_window",
          scope: alias ? `${alias}:${name}` : name,
          status: used >= 100 ? "exhausted" : "available",
          usedPercent: used,
          resetsAt: reset(window.resetsAt),
          windowMinutes: number(window.windowDurationMins)
        });
      }
      if (
        snapshot.spendControlReached === true ||
        ([
          "rate_limit_reached",
          "workspace_owner_credits_depleted",
          "workspace_member_credits_depleted",
          "workspace_owner_usage_limit_reached",
          "workspace_member_usage_limit_reached"
        ].includes(String(snapshot.rateLimitReachedType)) &&
          (snapshot.rateLimitReachedType !== "rate_limit_reached" ||
            !signals
              .slice(snapshotStart)
              .some((signal) => signal.status === "exhausted")))
      ) {
        signals.push({
          ...base,
          source: "codex_account_rate_limits",
          kind: "subscription_exhausted",
          scope: alias,
          status: "exhausted"
        });
      }
    }
    if (signals.length) return signals;
  }
  const nativeError = event.error ?? record(event.params).error;
  const error = record(nativeError);
  const typedError =
    typeof nativeError === "string"
      ? nativeError
      : (error.codexErrorInfo ?? error.type);
  const text = [
    event.message,
    error.message,
    event.type === "result" && event.is_error ? event.result : null,
    ...(event.type === "result" && event.is_error && Array.isArray(event.errors)
      ? (event.errors as unknown[])
      : [])
  ]
    .filter((item): item is string => typeof item === "string")
    .join("\n");
  // Only inspect diagnostic event envelopes, never assistant/tool text.
  if (
    !["error", "turn.failed", "result", "assistant"].includes(
      String(event.type)
    ) &&
    event.method !== "error"
  )
    return [];
  let kind: SubscriptionQuotaSignal["kind"] | null = null;
  if (
    ["authentication_failed", "oauth_org_not_allowed"].includes(
      String(typedError)
    ) ||
    /authentication failed|unauthorized|invalid (?:api key|authentication)|token (?:expired|revoked)/i.test(
      text
    )
  )
    kind = "authentication_error";
  else if (typedError === "billing_error") kind = "billing_error";
  else if (
    typedError === "usageLimitExceeded" ||
    /\bCODEX_SUBSCRIPTION_EXHAUSTED\b/.test(text) ||
    /you(?:'|’)ve hit your usage limit|usage limit (?:has been )?(?:reached|exceeded)|weekly (?:usage )?limit (?:reached|exceeded)/i.test(
      text
    )
  )
    kind = "subscription_exhausted";
  else if (
    typedError === "rate_limit" ||
    /\b429\b|rate limit|too many requests/i.test(text)
  )
    kind = "transient_rate_limit";
  return kind
    ? [
        {
          ...base,
          source: "native_error",
          kind,
          status: kind === "subscription_exhausted" ? "exhausted" : "unknown"
        }
      ]
    : [];
}

export function parseSubscriptionQuotaOutput(
  provider: SubscriptionQuotaProvider,
  stdout: string,
  observedAt = new Date().toISOString()
): SubscriptionQuotaSignal[] {
  const signals: SubscriptionQuotaSignal[] = [];
  for (const line of stdout.split("\n")) {
    try {
      signals.push(
        ...parseSubscriptionQuotaEvent(provider, JSON.parse(line), observedAt)
      );
    } catch {
      /* Non-JSON output is not structured quota evidence. */
    }
  }
  return signals;
}

export function isSubscriptionExhausted(
  signal: SubscriptionQuotaSignal
): boolean {
  return (
    signal.kind === "subscription_exhausted" ||
    (signal.kind === "subscription_window" && signal.status === "exhausted")
  );
}

export function emitSubscriptionQuotaEvidence(
  signals: SubscriptionQuotaSignal[],
  environment: NodeJS.ProcessEnv = process.env
): void {
  if (environment.KOED_BENCHMARK_PROGRESS !== "1" || signals.length === 0)
    return;
  const sanitized = parseSubscriptionQuotaEvidence({
    schema_version: "koed-subscription-quota-v1",
    signals
  });
  process.stdout.write(
    `KOED_BENCHMARK_QUOTA ${JSON.stringify({ schema_version: "koed-subscription-quota-v1", signals: sanitized })}\n`
  );
}

/** Reject malformed public evidence; never cast arbitrary native JSON as a signal. */
export function parseSubscriptionQuotaEvidence(
  value: unknown
): SubscriptionQuotaSignal[] {
  const evidence = record(value);
  if (
    evidence.schema_version !== "koed-subscription-quota-v1" ||
    !Array.isArray(evidence.signals) ||
    evidence.signals.length > 1000
  )
    throw new Error("Invalid subscription quota evidence");
  return evidence.signals.map((value: unknown) => {
    const item = record(value);
    if (
      !["codex", "claude"].includes(String(item.provider)) ||
      ![
        "codex_account_rate_limits",
        "claude_rate_limit_event",
        "native_error"
      ].includes(String(item.source)) ||
      ![
        "subscription_window",
        "subscription_exhausted",
        "transient_rate_limit",
        "authentication_error",
        "billing_error"
      ].includes(String(item.kind)) ||
      !["available", "warning", "exhausted", "unknown"].includes(
        String(item.status)
      ) ||
      !(
        item.scope === null ||
        (typeof item.scope === "string" &&
          /^[a-zA-Z0-9_.:-]{1,100}$/.test(item.scope))
      ) ||
      !["usedPercent", "windowMinutes"].every(
        (key) => item[key] === null || number(item[key]) !== null
      ) ||
      !(item.resetsAt === null || reset(item.resetsAt) !== null) ||
      typeof item.observedAt !== "string" ||
      !Number.isFinite(Date.parse(item.observedAt))
    )
      throw new Error("Invalid subscription quota signal");
    // Copy the allowlist so extra native fields cannot enter durable public evidence.
    return Object.fromEntries(
      [
        "provider",
        "source",
        "kind",
        "scope",
        "status",
        "usedPercent",
        "resetsAt",
        "windowMinutes",
        "observedAt"
      ].map((key) => [key, item[key]])
    ) as unknown as SubscriptionQuotaSignal;
  });
}
