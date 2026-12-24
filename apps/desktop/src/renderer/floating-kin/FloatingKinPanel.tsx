import { useEffect, useRef, type ReactNode } from "react";
import { Settings } from "lucide-react";
import type {
  FloatingKinActivity,
  FloatingKinPreview,
  FloatingKinSummary,
  FloatingKinSummaryRequest
} from "@koed-labs/shared";
import { displayConversationTitle } from "@koed-labs/shared/conversation-title";
import { conversationClient } from "../v1/conversation/presentation.js";
import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import { previewText } from "./preview-text.js";
import "../v1/conversation/conversation-summary.css";

export type Conversation = FloatingKinActivity["conversations"][number];
export const clientNames = {
  "grok-build-cli": "Grok Build CLI",
  "grok-build-desktop": "Grok Build Desktop",
  "antigravity-app": "Antigravity",
  "antigravity-cli": "Antigravity",
  codex: "Codex",
  "claude-code": "Claude Code",
  pi: "Pi"
} as const;

export function ClientMark({ client }: { client: Conversation["client"] }) {
  const { id } = conversationClient(client);
  return <span className="fk-client">{id && <AiClientLogo id={id} />}</span>;
}

function CaptureTime({ iso }: { iso: string }) {
  return <time dateTime={iso}>{new Date(iso).toLocaleString()}</time>;
}

const failures = {
  no_evidence: "No captured evidence for this summary.",
  client_unavailable:
    "Check your Memory Model in Settings → AI models before generating a summary.",
  unavailable: "Summary unavailable. Try again from Floating Kin.",
  cancelled: "Summary cancelled.",
  busy: "A summary is already in progress.",
  timed_out: "Summary timed out. Try again."
} satisfies Record<Exclude<FloatingKinSummary["status"], "answered">, string>;

function Answer({
  result
}: {
  result: Extract<FloatingKinSummary, { status: "answered" }>;
}) {
  return (
    <>
      <section className="fk-copy">
        <h3>Captured</h3>
        <p>{result.captured}</p>
      </section>
      {result.inferred ? (
        <section className="fk-copy">
          <h3>Inferred</h3>
          <p>{result.inferred}</p>
        </section>
      ) : null}
      <details className="fk-sources">
        <summary>Captured sources ({result.sources.length})</summary>
        <ul>
          {result.sources.map((source) => (
            <li key={`${source.kind}:${source.id}`}>
              {source.kind === "conversation_item"
                ? "Conversation item"
                : "Memory Event"}{" "}
              · <CaptureTime iso={source.occurredAt} />
              <small>{source.id}</small>
            </li>
          ))}
        </ul>
      </details>
      {result.truncated ? (
        <p className="fk-note">Evidence was truncated.</p>
      ) : null}
      <footer className="fk-note">
        <div>
          Koed as of <CaptureTime iso={result.asOf} />
        </div>
        <div>
          {clientNames[result.client]} · {result.model}
          {result.effort ? ` · ${result.effort} effort` : ""}
        </div>
      </footer>
    </>
  );
}

function CapturedPreview({
  preview
}: {
  preview: NonNullable<FloatingKinPreview> | undefined;
}) {
  const request = preview?.request;
  const reply = preview?.reply;
  const previous =
    request &&
    reply &&
    Date.parse(reply.occurredAt) < Date.parse(request.occurredAt);

  return (["request", "reply"] as const).map((side) => {
    const snippet = preview?.[side];
    const excerpt = snippet && previewText(snippet.text);
    return (
      <section
        key={side}
        className="fk-copy fk-preview"
        aria-busy={preview === undefined}
      >
        <h3>
          {side === "request" ? "Last Captured Request" : "Last Captured Reply"}
        </h3>
        {side === "reply" && previous && (
          <small className="fk-note">Before this request</small>
        )}
        {excerpt ? (
          <p>{excerpt.replace(/[.…]+$/u, "")}…</p>
        ) : !snippet ? (
          <div className="fk-preview-loading">
            {preview && (
              <span className="fk-visually-hidden">
                No {side} captured yet.
              </span>
            )}
            <span className="fk-skeleton" aria-hidden />
            <span className="fk-skeleton" aria-hidden />
          </div>
        ) : (
          <p className="fk-note">Preview unavailable.</p>
        )}
      </section>
    );
  });
}

export function FloatingKinPanel({
  conversation,
  preview,
  age,
  summaryCard,
  view,
  isCancelling,
  close,
  summarize,
  cancel,
  openLastSummary,
  openAiModels,
  openConversation
}: {
  conversation: Conversation;
  // undefined while the first preview for this Conversation is loading.
  preview: FloatingKinPreview | undefined;
  age: string;
  summaryCard?: ReactNode;
  view: {
    request: FloatingKinSummaryRequest;
    result: FloatingKinSummary | null;
    reopening?: boolean;
  } | null;
  isCancelling: boolean;
  close: () => void;
  summarize: () => void;
  cancel: () => void;
  openLastSummary?: () => void;
  openAiModels?: () => void;
  // Opens this Conversation in Koed Desktop.
  openConversation?: () => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeButton.current?.focus();
  }, [conversation.sessionId]);
  const result = view?.result;
  const working = !!view && !result && !isCancelling;
  const status = isCancelling
    ? "Cancelling summary…"
    : working
      ? view.reopening
        ? "Opening last summary…"
        : "Summarizing captured work…"
      : result?.status === "answered"
        ? "Summary ready."
        : result
          ? view?.reopening && result.status === "unavailable"
            ? "Last summary is no longer available."
            : failures[result.status]
          : "";
  const showingSummary =
    view && (working || isCancelling || result?.status === "answered");
  // The first preview for this Conversation hasn't arrived yet.
  const loading = !showingSummary && preview === undefined;
  const title = showingSummary
    ? view.request.action === "project"
      ? "Project summary"
      : "Conversation summary"
    : preview === undefined
      ? ""
      : (displayConversationTitle(preview?.title) ?? "Conversation");
  return (
    <section
      className="fk-panel"
      data-fk-hit
      id="floating-kin-summary"
      role="dialog"
      aria-labelledby="fk-panel-title"
    >
      <header className="fk-header">
        <div>
          <h2
            id="fk-panel-title"
            title={title || undefined}
            aria-busy={loading || undefined}
          >
            {loading ? (
              <span className="fk-skeleton fk-skeleton-title" aria-hidden />
            ) : openConversation && !showingSummary && title ? (
              <button
                type="button"
                className="fk-title-link"
                onClick={openConversation}
              >
                {title}
              </button>
            ) : (
              title
            )}
          </h2>
          <small className="fk-meta">
            <ClientMark client={conversation.client} />{" "}
            {clientNames[conversation.client]}
            {preview?.projectName && (
              <>
                {" · "}
                <span className="fk-project-name" title={preview.projectName}>
                  {preview.projectName}
                </span>
              </>
            )}
            {` · Captured ${age} ago`}
          </small>
        </div>
        <button
          type="button"
          ref={closeButton}
          onClick={close}
          aria-label="Close summary"
        >
          ×
        </button>
      </header>
      <div
        className="fk-body"
        tabIndex={0}
        aria-label={
          showingSummary ? "Summary content" : "Captured Conversation context"
        }
      >
        <div className="fk-body-content">
          {/* An action's own message (an error, say) outranks the loading
              note, which only screen readers hear. */}
          <p
            role="status"
            className={
              loading && !status ? "fk-note fk-visually-hidden" : "fk-note"
            }
          >
            {status || (loading ? "Loading captured context…" : "")}
          </p>
          {summaryCard}
          {result?.status === "answered" && (
            <section
              className="v1-conversation-summary is-popover fk-previous-summary"
              aria-label="Previous summary"
            >
              <Answer result={result} />
            </section>
          )}
          {preview !== null && <CapturedPreview preview={preview} />}
          {working ? (
            <button
              type="button"
              onClick={() => {
                closeButton.current?.focus();
                cancel();
              }}
            >
              Cancel
            </button>
          ) : (
            <>
              {openLastSummary && result?.status !== "answered" ? (
                <button
                  type="button"
                  disabled={isCancelling}
                  onClick={() => {
                    closeButton.current?.focus();
                    openLastSummary();
                  }}
                >
                  Open last summary
                </button>
              ) : null}
              {!summaryCard && (
                <div className="fk-actions">
                  <button
                    type="button"
                    disabled={isCancelling}
                    onClick={() => {
                      closeButton.current?.focus();
                      summarize();
                    }}
                  >
                    Summarize conversation
                  </button>
                  {openAiModels ? (
                    <button
                      type="button"
                      className="fk-settings-button"
                      aria-label="AI models settings"
                      title="AI models settings"
                      onClick={openAiModels}
                    >
                      <Settings aria-hidden="true" size={16} />
                    </button>
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
