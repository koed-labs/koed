import { useState } from "react";
import { summaryAutoRefreshEnabled } from "../summary-features.js";

export const summaryRefreshIntervals = [0, 1, 5, 15, 30];
export const defaultSummaryRefresh = { conversation: 0 };

function storedPreferences(key: string): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (saved && typeof saved === "object" && !Array.isArray(saved))
      return saved as Record<string, unknown>;
  } catch {
    // Missing or invalid local preferences use the default cadence.
  }
  return {};
}

export function useSummaryRefresh(scope: string | null) {
  const key =
    summaryAutoRefreshEnabled && scope ? `koed:summary-refresh:${scope}` : null;
  const [record, setRecord] = useState<{
    key: string;
    value: { conversation: number };
  }>();
  const saved =
    key && record?.key !== key
      ? storedPreferences(key).conversation
      : undefined;
  const value =
    key && record?.key === key
      ? record.value
      : typeof saved === "number" && summaryRefreshIntervals.includes(saved)
        ? { conversation: saved }
        : defaultSummaryRefresh;
  const update = (minutes: number) => {
    if (!key || !summaryRefreshIntervals.includes(minutes)) return;
    const next = { conversation: minutes };
    localStorage.setItem(
      key,
      JSON.stringify({ ...storedPreferences(key), ...next })
    );
    setRecord({ key, value: next });
  };
  return { value, update: key ? update : undefined };
}
