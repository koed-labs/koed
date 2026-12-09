import { useRef, useState } from "react";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue
} from "@koed-labs/ui";
import { ChevronRight } from "lucide-react";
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
import { assignmentFrom } from "../../views/preferences/local-ai-client-settings-helpers.js";
import { MemoryModelLink } from "../MemoryModelSettings.js";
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
  read,
  onOpenMemoryModel
}: {
  refresh?: ReturnType<typeof useSummaryRefresh> | undefined;
  read: LocalAiClientReadModel | null;
  onOpenMemoryModel: () => void;
}) {
  const [error, setError] = useState<string>();
  const portal = useRef<HTMLDivElement>(null);
  const model = read && assignmentFrom(read, projectSummaryModelFlow);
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
        <MemoryModelLink
          read={read}
          assignment={model}
          onOpen={onOpenMemoryModel}
        />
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
