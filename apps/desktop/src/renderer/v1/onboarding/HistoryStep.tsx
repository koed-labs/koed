import { useEffect, useRef, useState } from "react";
import { ArrowRight, CalendarDays, History, Radio } from "lucide-react";
import { Input } from "@koed-labs/ui";
import {
  isHistoryLookback,
  MAX_HISTORY_DAYS,
  type HistoryPreference
} from "@koed-labs/shared/historical-ingestion-progress";
import { useHistoryConfirmation } from "./use-history-confirmation.js";
import "./history-step.css";

type Scope = "all" | "recent" | "none";
const options = [
  [
    "all",
    History,
    "All available history",
    "Import every conversation that your capture rules allow. Large imports take more time and disk space."
  ],
  [
    "recent",
    CalendarDays,
    "Recent conversations",
    "Choose how many days to include."
  ],
  [
    "none",
    Radio,
    "New conversations only",
    "Skip earlier conversations and keep saving new ones."
  ]
] as const;

function recentDescription(days: number) {
  const start = new Date(Date.now() - days * 86_400_000);
  const date = start.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric"
  });
  return (
    "Koed will import conversations active since about " +
    date +
    ". They can include older messages."
  );
}

function managedDescription(value: HistoryPreference) {
  if (value === "none") return "Koed will save new conversations only.";
  if (value === "all")
    return "Koed will import all available history that your capture rules allow.";
  return (
    "Koed will import conversations from the last " +
    value.toLocaleString() +
    (value === 1 ? " day" : " days") +
    " before the first scan."
  );
}

export function HistoryStep({
  disabled,
  onBack,
  onContinue
}: {
  disabled: boolean;
  onBack: () => void;
  onContinue: () => void;
}) {
  const [scope, setScope] = useState<Scope | null>(null);
  const [text, setText] = useState("30");

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const days = Number(text);
  const valid = /^\d+$/.test(text) && isHistoryLookback(days);

  const choice = scope === "recent" ? (valid ? days : null) : scope;
  const {
    managed,
    value,
    blocked,
    working,
    loading,
    confirm,
    problem,
    clearIssue,
    refresh
  } = useHistoryConfirmation(choice, disabled, onContinue);
  return (
    <div className="lp-client-panel lp-history">
      <h1 tabIndex={-1} ref={heading}>
        What can Koed remember?
      </h1>
      <p className="lp-client-intro">
        Koed saves new conversations from your connected clients in Personal
        Memory.{" "}
        {managed === "external"
          ? "Your external runtime sets the history range."
          : managed
            ? "Your environment sets the history range."
            : "Choose which earlier conversations to include."}
      </p>
      {managed === "external" ? (
        <p className="lp-managed">
          Koed cannot check the range here. Your runtime may import all
          available history. Check its settings before you continue.
        </p>
      ) : managed && value !== null ? (
        <p className="lp-managed">{managedDescription(value)}</p>
      ) : (
        <div
          role="radiogroup"
          aria-label="Conversation history"
          className="lp-client-list"
        >
          {options.map(([id, Icon, title, description]) => {
            const active = scope === id;
            const editing = active && id === "recent";
            return (
              <div
                className={"lp-client-card" + (active ? " is-selected" : "")}
                key={id}
              >
                <label className="lp-history-option">
                  <Icon size={19} aria-hidden="true" />
                  <span>
                    <strong>{title}</strong>
                    <small>
                      {editing
                        ? valid
                          ? recentDescription(days)
                          : "Enter a valid number of days"
                        : description}
                    </small>
                  </span>
                  <input
                    type="radio"
                    name="history-scope"
                    checked={active}
                    disabled={blocked}
                    onChange={() => {
                      setScope(id);
                      clearIssue();
                    }}
                  />
                </label>
                {editing && (
                  <div className="lp-history-days">
                    {[7, 30, 90].map((n) => (
                      <button
                        type="button"
                        key={n}
                        aria-pressed={days === n}
                        disabled={blocked}
                        onClick={() => setText(String(n))}
                      >
                        {n} days
                      </button>
                    ))}
                    <label>
                      <Input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={MAX_HISTORY_DAYS}
                        step={1}
                        aria-label="Exact lookback in days"
                        aria-invalid={!valid || undefined}
                        disabled={blocked}
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                      />
                      {days === 1 ? "day" : "days"}
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {!managed && (
        <p className="lp-history-note">
          You can change the range in Settings → History.
        </p>
      )}
      {problem && (
        <p className="lp-error" role="alert">
          {problem}{" "}
          {refresh && (
            <button
              className="lp-text-button"
              disabled={working}
              onClick={refresh}
            >
              Refresh
            </button>
          )}
        </p>
      )}
      <div className="lp-client-actions">
        <button className="lp-text-button" disabled={working} onClick={onBack}>
          Back
        </button>
        <button
          className="lp-primary-button"
          aria-live="polite"
          aria-busy={working || loading}
          disabled={blocked || (value === null && managed !== "external")}
          onClick={() => void confirm()}
        >
          {working
            ? "Saving your choice…"
            : loading
              ? "Loading…"
              : value !== null && value !== "none"
                ? "Import history"
                : "Continue"}
          {!working && !loading && <ArrowRight size={16} />}
        </button>
      </div>
    </div>
  );
}
