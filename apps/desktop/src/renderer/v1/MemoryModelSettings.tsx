import { useState, type ReactNode } from "react";
import { Button } from "@koed-labs/ui";
import { ProjectChoice } from "./project-management/controls.js";
import {
  BookOpen,
  Layers,
  MessagesSquare,
  TextCursorInput
} from "lucide-react";
import {
  antigravityModelLabel,
  fixedGrokEffort,
  reasoningLabel,
  type useMemoryModel
} from "./use-memory-model.js";
import {
  assignmentFrom,
  modelLabel,
  snapshotFor,
  type ReadModel,
  type Draft
} from "../views/preferences/local-ai-client-settings-helpers.js";
import { ClientIcon } from "./ClientIcon.js";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import { Group, PageLink, SettingsErrorNotice } from "./settings-controls.js";
import { clients, type ClientId } from "./onboarding/model.js";
import "./memory-model-settings.css";

export type MemoryModelIssue = {
  provider: ClientId;
  model?: string;
  reason: string;
  claudeSignIn?: boolean;
  repairable?: boolean;
};

const claudeLoginCommand = "claude auth login";

function describeAssignment(read: ReadModel, assignment: Draft) {
  const {
    provider,
    ai_client_instance_id: id,
    model,
    reasoning_effort: effort
  } = assignment;
  const client =
    read.instances.find((i) => i.instanceId === id)?.displayName ??
    clients.find((c) => c.id === provider)?.label ??
    provider;
  const reported = snapshotFor(read, id)?.models.find((m) => m.id === model);
  const label = reported ? modelLabel(reported) : model;
  const fixed =
    provider === "grok-build" && effort === "none"
      ? fixedGrokEffort(reported)
      : undefined;
  const display =
    provider === "antigravity"
      ? antigravityModelLabel(model, label)
      : {
          label,
          reasoning: fixed
            ? reasoningLabel(fixed)
            : effort === "none"
              ? undefined
              : reasoningLabel(effort)
        };
  return [
    client,
    display.label,
    display.reasoning && display.reasoning + " reasoning"
  ]
    .filter(Boolean)
    .join(" · ");
}

export function MemoryModelLink({
  read,
  assignment,
  mixed,
  needsAttention,
  onOpen
}: {
  read: ReadModel | null;
  assignment: Draft | null;
  mixed?: boolean;
  needsAttention?: boolean;
  onOpen: () => void;
}) {
  const provider = assignment?.provider;
  return (
    <PageLink
      page="memory-model"
      ariaLabel="Open Memory Model settings"
      onOpen={onOpen}
      icon={provider && <ClientIcon id={provider} />}
      note={
        needsAttention
          ? read && assignment
            ? `${describeAssignment(read, assignment)} · Needs attention`
            : "A saved model needs attention"
          : read && assignment
            ? describeAssignment(read, assignment)
            : mixed
              ? "Different models by task"
              : "Choose an AI Client, model and reasoning level."
      }
    />
  );
}

const tasks = [
  [
    "mcp_memory_answer",
    MessagesSquare,
    "Memory Answers",
    "Answers questions and summarizes Conversations and Projects."
  ],
  [
    "lcm_summary",
    Layers,
    "LCM summaries",
    "Condenses older parts of a Conversation."
  ],
  [
    "session_title",
    TextCursorInput,
    "Session titles",
    "Names captured sessions."
  ],
  [
    "curated_memory_review",
    BookOpen,
    "Curated Memory reviews",
    "Reviews proposed changes to Curated Memory."
  ]
] as const;

export function MemoryModelSettings({
  onSaved,
  picker,
  writable,
  issues,
  onCheck,
  onCopyCommand,
  onRepair,
  onPrivateProfileRequired,
  profileOpen,
  busy,
  children
}: {
  onSaved: () => void;
  picker: ReturnType<typeof useMemoryModel>;
  writable: boolean;
  issues: readonly MemoryModelIssue[];
  onCheck: (id: ClientId) => void;
  onCopyCommand: (command: string) => void;
  onRepair: (id: ClientId, label: string) => void;
  onPrivateProfileRequired: () => void;
  profileOpen: boolean;
  busy: boolean;
  children?: ReactNode;
}) {
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const currentModelNote =
    picker.read &&
    picker.common &&
    (picker.dirty || picker.fields.some((field) => !field.value)) ? (
      <p>In use · {describeAssignment(picker.read, picker.common)}</p>
    ) : null;
  const save = async () => {
    if (await picker.save(onPrivateProfileRequired)) onSaved();
  };
  return (
    <section
      id="v1-memory-model"
      className="memory-model-settings v1-project-ui"
      aria-label="Memory Model"
      tabIndex={-1}
      ref={setPortal}
    >
      <ul className="memory-model-usage" aria-label="Memory tasks">
        {tasks.map(([key, Icon, title, description]) => {
          const assignment =
            picker.mixed && picker.read
              ? assignmentFrom(picker.read, key)
              : null;
          return (
            <li key={key}>
              <Icon aria-hidden="true" />
              <span className="row-copy">
                <strong>{title}</strong>
                <small>{description}</small>
                {picker.mixed && (
                  <small>
                    {picker.read && assignment
                      ? describeAssignment(picker.read, assignment)
                      : "No model selected"}
                  </small>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {picker.mixed && (
        <p role="status">
          Memory tasks currently use different settings. Saving applies your
          choice to all four.
        </p>
      )}
      {picker.hasClients ? (
        <>
          <Group title="Choose a model">
            {picker.fields.map((field) => (
              <div key={field.label} className="memory-model-row">
                <strong>{field.label}</strong>
                <ProjectChoice
                  {...field}
                  leading={
                    field.label === "AI Client" &&
                    picker.selectedProvider && (
                      <AiClientLogo
                        id={picker.selectedProvider}
                        className={
                          "memory-model-logo " + picker.selectedProvider
                        }
                      />
                    )
                  }
                  portalContainer={portal}
                  disabled={
                    picker.saving ||
                    profileOpen ||
                    !writable ||
                    (field.label === "Reasoning" && picker.reasoningFixed) ||
                    !field.options.length
                  }
                />
              </div>
            ))}
          </Group>
          <div className="memory-model-footer">
            {currentModelNote}
            {picker.dirty && (
              <Button
                size="sm"
                variant="ghost"
                disabled={picker.saving || profileOpen}
                onClick={picker.reset}
              >
                Revert
              </Button>
            )}
            <Button
              size="sm"
              disabled={
                profileOpen ||
                !picker.canSubmit ||
                (picker.unchanged && !picker.canSetUpPrivateProfile)
              }
              onClick={() => void save()}
            >
              {picker.saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </>
      ) : (
        <>
          {currentModelNote}
          <p role="status">
            {picker.refreshing
              ? "Loading AI Clients…"
              : "No AI Clients are ready to run a Memory Model."}
          </p>
        </>
      )}
      {issues.length > 0 && (
        <Group title="Model availability">
          {clients.map(({ id, label }) => {
            const clientIssues = issues.filter(
              ({ provider }) => provider === id
            );
            if (!clientIssues.length) return null;
            const signIn = clientIssues.some(
              ({ claudeSignIn }) => claudeSignIn
            );
            const repair = clientIssues.some(({ repairable }) => repairable);
            const check = clientIssues.some(({ repairable }) => !repairable);
            const reasons = new Set(
              clientIssues.flatMap(({ claudeSignIn, model, reason }) =>
                claudeSignIn ? [] : [model ? `${model} · ${reason}` : reason]
              )
            );
            return (
              <div className="memory-model-issue" key={id}>
                <strong>{label}</strong>
                <div
                  role={
                    clientIssues.some(({ model }) => model)
                      ? "alert"
                      : undefined
                  }
                >
                  {signIn && (
                    <p>
                      Run this command in your terminal to sign in to Claude
                      Code.
                    </p>
                  )}
                  {[...reasons].map((reason) => (
                    <p key={reason}>{reason}</p>
                  ))}
                </div>
                {signIn && (
                  <div className="memory-model-actions">
                    <code>{claudeLoginCommand}</code>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onCopyCommand(claudeLoginCommand)}
                    >
                      Copy command
                    </Button>
                  </div>
                )}
                <div className="memory-model-actions">
                  {repair && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => onRepair(id, label)}
                    >
                      Repair {label}
                    </Button>
                  )}
                  {check && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => onCheck(id)}
                    >
                      Check {label} again
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </Group>
      )}
      {children}
      {picker.loadError && (
        <SettingsErrorNotice
          message="Couldn’t check model availability."
          detail={picker.loadError}
          role="status"
        >
          <Button size="sm" variant="outline" onClick={() => picker.retry()}>
            Check models again
          </Button>
        </SettingsErrorNotice>
      )}
      {!profileOpen && picker.settingsError && (
        <SettingsErrorNotice {...picker.settingsError} />
      )}
    </section>
  );
}
