import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Input, Slider } from "@koed-labs/ui";
import {
  MAX_HISTORY_DAYS,
  isHistoryLookback,
  type HistoryPreference
} from "@koed-labs/shared/historical-ingestion-progress";

const presets = ["none", 1, 7, 30, 90, 180, 365, "all"] as const;
const last = presets.length - 1;
export const rangeName = (days: HistoryPreference) =>
  days === "none"
    ? "New conversations only"
    : days === "all"
      ? "All history"
      : days.toLocaleString() + (days === 1 ? " day" : " days");

// Keep preset positions stable when the number field specifies an intermediate range.
function position(days: HistoryPreference) {
  if (days === "none") return 0;
  if (days === "all") return last;
  const upper = presets.findIndex(
    (n) => n === "all" || (typeof n === "number" && n > days)
  );
  const lower = Number(presets[upper - 1]);
  const fraction =
    upper === last
      ? Math.min(0.94, 1 - lower / days)
      : (days - lower) / (Number(presets[upper]) - lower);
  return upper - 1 + fraction;
}

export function HistoryLookbackControl({
  value,
  disabled,
  onChange,
  children
}: {
  value: HistoryPreference | null;
  disabled: boolean;
  onChange: (value: HistoryPreference | null) => void;
  children: ReactNode;
}) {
  const [text, setText] = useState<string | null>(null);
  const start = useRef(value);
  const invalid = text !== null;
  const index = position(value ?? "all");
  const select = (next: HistoryPreference | null) => {
    setText(null);
    onChange(next);
  };
  function sliderKey(e: KeyboardEvent) {
    const target: Record<string, number> = {
      ArrowLeft: Math.ceil(index) - 1,
      ArrowDown: Math.ceil(index) - 1,
      ArrowRight: Math.floor(index) + 1,
      ArrowUp: Math.floor(index) + 1,
      Home: 0,
      End: last,
      PageDown: 0,
      PageUp: last
    };
    const next = target[e.key];
    if (disabled || next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    select(presets[Math.max(0, Math.min(last, next))]!);
  }
  return (
    <section className="history-card lookback" aria-label="History lookback">
      <div className="range-heading">
        <div>
          <h3>History lookback</h3>
          <p>
            {value === "none"
              ? "Koed saves new conversations and skips earlier ones."
              : "Koed counts back from the first scan of each connected client."}
          </p>
        </div>
        <label className="range-value">
          <Input
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_HISTORY_DAYS}
            step={1}
            disabled={disabled}
            aria-label="Exact lookback in days"
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? "history-day-error" : undefined}
            aria-valuetext={
              invalid
                ? undefined
                : value === null
                  ? "Different ranges"
                  : rangeName(value)
            }
            value={text ?? (typeof value === "number" ? String(value) : "")}
            placeholder={
              value === null
                ? "Varies"
                : value === "none"
                  ? "New only"
                  : "All history"
            }
            onFocus={(e) => {
              start.current = value;
              e.currentTarget.select();
            }}
            onChange={(e) => {
              const raw = e.target.value;
              if (/^\d+$/.test(raw) && isHistoryLookback(Number(raw)))
                select(Number(raw));
              else setText(raw);
            }}
            onBlur={() => {
              if (invalid) onChange(start.current);
              setText(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                select(start.current);
                e.currentTarget.blur();
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (!invalid) e.currentTarget.blur();
              } else if (value === "all" && e.key === "ArrowDown") {
                e.preventDefault();
                select(365);
              }
            }}
          />
          {(typeof value === "number" || text !== null) && (
            <span aria-hidden="true">{value === 1 ? "day" : "days"}</span>
          )}
        </label>
      </div>
      <div
        className="slider-wrap"
        data-mixed={value === null}
        onKeyDownCapture={sliderKey}
      >
        <Slider
          label="History lookback"
          valueText={value === null ? "Different ranges" : rangeName(value)}
          min={0}
          max={last}
          step={0.00001}
          value={index}
          disabled={disabled}
          onValueChange={(n) => select(presets[Math.round(n)]!)}
        />
      </div>
      <div className="ticks">
        {presets.map((n, i) => (
          <button
            type="button"
            key={n}
            disabled={disabled}
            style={{ left: (100 * i) / last + "%" }}
            aria-label={rangeName(n)}
            title={rangeName(n)}
            aria-pressed={value === n}
            onClick={() => select(n)}
          >
            <span>
              {n === "none"
                ? "New"
                : n === "all"
                  ? "All"
                  : n === 365
                    ? "1 year"
                    : rangeName(n)}
            </span>
          </button>
        ))}
      </div>
      {invalid ? (
        <p className="range-note" role="alert" id="history-day-error">
          Enter a positive whole number of days.
        </p>
      ) : (
        children
      )}
    </section>
  );
}
