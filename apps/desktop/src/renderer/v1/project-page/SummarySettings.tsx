import { useEffect, useRef, useState } from "react";
import {
  Button,
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue
} from "@koed-labs/ui";
import { ChevronRight, Settings } from "lucide-react";
import {
  conversationSummaryIngredients,
  conversationSummaryInstructions,
  conversationSummaryPrompt,
  projectSummaryIngredients,
  projectSummaryInstructions,
  projectSummaryModelFlow,
  projectSummaryPrompt
} from "@koed-labs/shared/floating-kin";
import type { LocalAiClientReadModel } from "../../../ipc/local-ai-client-protocol.js";
import type { DesktopApi } from "../../../types.js";
import { assignmentFrom } from "../../views/preferences/local-ai-client-settings-helpers.js";
import { clients } from "../onboarding/model.js";
import { Group, Row } from "../settings-controls.js";
import { summaryAutoRefreshEnabled } from "../summary-features.js";
import {
  defaultSummaryRefresh,
  summaryRefreshIntervals,
  type useSummaryRefresh
} from "./use-summary-refresh.js";

const cadenceOptions = summaryRefreshIntervals.map((minutes) => ({
  value: String(minutes),
  label:
    minutes === 0
      ? "Off"
      : `Every ${minutes} ${minutes === 1 ? "minute" : "minutes"}`
}));

const summaryDetails = [
  {
    title: "Conversation summaries",
    ingredients: conversationSummaryIngredients,
    prompt: conversationSummaryPrompt,
    instructions: conversationSummaryInstructions
  },
  {
    title: "Project summaries",
    ingredients: projectSummaryIngredients,
    prompt: projectSummaryPrompt,
    instructions: projectSummaryInstructions
  }
];

export function SummarySettings({
  refresh,
  modelApi,
  onOpenMemoryModel
}: {
  refresh?: ReturnType<typeof useSummaryRefresh> | undefined;
  modelApi?: DesktopApi["localAiClients"];
  onOpenMemoryModel: () => void;
}) {
  const [error, setError] = useState<string>();
  const [read, setRead] = useState<LocalAiClientReadModel | null>(null);
  const portal = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!modelApi) return;
    let active = true;
    void modelApi.list().then(
      (result) => {
        if (active) setRead(result?.readModel ?? null);
      },
      () => {
        if (active) setRead(null);
      }
    );
    return () => {
      active = false;
    };
  }, [modelApi]);
  const model = read && assignmentFrom(read, projectSummaryModelFlow);
  const provider = model && clients.find(({ id }) => id === model.provider);
  const modelDetail = model
    ? [
        provider?.label ?? model.provider,
        model.model,
        model.reasoning_effort === "none"
          ? "Reasoning disabled"
          : `${model.reasoning_effort} reasoning effort`
      ].join(" · ")
    : "Uses the Memory Model and reasoning effort assigned in AI models.";
  return (
    <div ref={portal}>
      <Group title="Summary generation">
        {summaryAutoRefreshEnabled && (
          <Row
            title="Auto-refresh"
            description="Checks the open Conversation or Project and its recent expanded rows for newer evidence."
          >
            <Select
              items={cadenceOptions}
              value={String(
                (refresh?.value ?? defaultSummaryRefresh).conversation
              )}
              disabled={!refresh?.update}
              onValueChange={(next) => {
                if (next === null) return;
                try {
                  refresh?.update?.(Number(next));
                  setError(undefined);
                } catch {
                  setError("Could not save the auto-refresh cadence.");
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="v1-summary-cadence"
                aria-label="Summaries auto-refresh"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup
                portalContainer={portal}
                align="end"
                alignItemWithTrigger={false}
              >
                {cadenceOptions.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Row>
        )}
        <Row title="Memory Model" description={modelDetail}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Open Memory Model settings"
            title="Open Memory Model settings"
            onClick={onOpenMemoryModel}
          >
            <Settings aria-hidden="true" />
          </Button>
        </Row>
      </Group>
      {summaryDetails.map(({ title, ingredients, prompt, instructions }) => (
        <Group key={title} title={title}>
          <details className="v1-summary-disclosure">
            <summary className="setting-row">
              <span className="row-copy">
                <strong>Ingredients</strong>
              </span>
              <ChevronRight aria-hidden="true" />
            </summary>
            <div className="v1-summary-details">
              <ul className="v1-summary-ingredients">
                {ingredients.map((ingredient) => (
                  <li key={ingredient}>{ingredient}</li>
                ))}
              </ul>
            </div>
          </details>
          <details className="v1-summary-disclosure">
            <summary className="setting-row">
              <span className="row-copy">
                <strong>Prompt</strong>
              </span>
              <ChevronRight aria-hidden="true" />
            </summary>
            <div className="v1-summary-details">
              <div>
                <strong>Task prompt</strong>
                <p>{prompt}</p>
              </div>
              <div>
                <strong>Synthesis instructions</strong>
                <p>{instructions}</p>
              </div>
            </div>
          </details>
        </Group>
      ))}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
