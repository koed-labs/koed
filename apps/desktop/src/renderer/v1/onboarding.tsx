import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopStatusStore } from "../services/desktop-commands.js";
import { useDesktopStatus } from "../state/use-status.js";
import { Arrow, ClientSetup } from "./onboarding/ClientSetup.js";
import { HistoryStep } from "./onboarding/HistoryStep.js";
import { MemoryModelStep } from "./onboarding/MemoryModelStep.js";
import {
  HardwareStep,
  MlxReviewError,
  SetupAccelerationActions,
  ProcessingReadiness
} from "./onboarding/HardwareStep.js";
import { LoadingKin } from "./onboarding/LoadingKin.js";
import { OnboardingConfetti } from "./onboarding/OnboardingConfetti.js";
import {
  clientReady,
  clients,
  errorText,
  restoreAgent,
  restoreOnboarding,
  setupState,
  type ClientId,
  type OnboardingAgent,
  type OnboardingDraft
} from "./onboarding/model.js";
import { SetupProgress } from "./onboarding/SetupProgress.js";
import { useSetup } from "./onboarding/use-setup.js";
import "./onboarding.css";
export type { OnboardingAgent, OnboardingDraft } from "./onboarding/model.js";

export type V1OnboardingProps = {
  savedAgent?: OnboardingAgent | null;
  savedDraft?: unknown;
  onSaveDraft?: (draft: OnboardingDraft) => Promise<void> | void;
  onSaveAgent: (agent: OnboardingAgent) => Promise<void> | void;
  onComplete: () => Promise<void> | void;
  statusStore: DesktopStatusStore;
};
export function V1Onboarding({
  savedAgent,
  savedDraft,
  onSaveDraft,
  onSaveAgent,
  onComplete,
  statusStore
}: V1OnboardingProps) {
  const setup = useSetup();
  const [migrationTarget, setMigrationTarget] = useState<"MLX" | "GGUF">();
  const migrating = !!migrationTarget;
  const [setupStarted, setSetupStarted] = useState(false);
  const state = setupState(setup.error ? null : setup.snapshot);
  const { busyCommand } = useDesktopStatus(statusStore);
  const [restored] = useState(() => restoreOnboarding(savedDraft));
  const [screen, setScreen] = useState<OnboardingDraft["step"]>(
    restored.step === "complete" ? "clients" : restored.step
  );
  const [agent] = useState(() => restoreAgent(savedAgent, savedDraft));
  const agentSaved = useRef(!!savedAgent?.name.trim());
  const [draftRetry, setDraftRetry] = useState(0);
  const [selected, setSelected] = useState(restored.selected);
  const [processing, setProcessing] = useState(restored.processing);
  const [selectionInitialized, setSelectionInitialized] = useState(
    restored.selectionInitialized
  );
  const [feedback, setFeedback] = useState({
    found: 0,
    scanned: false,
    failed: false
  });
  const [messageIndex, setMessageIndex] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const finishLock = useRef(false);
  const workspace = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(true);
  const draftWrites = useRef<Promise<void>>(Promise.resolve());
  const saveDraftRef = useRef(onSaveDraft);
  const draftSequence = useRef(0);
  saveDraftRef.current = onSaveDraft;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const sequence = ++draftSequence.current;
    const draft: OnboardingDraft = {
      version: 2,
      step: screen,
      selected,
      selectionInitialized,
      ...(processing ? { processing } : {}),
      agent
    };
    draftWrites.current = draftWrites.current
      .catch(() => undefined)
      .then(() => saveDraftRef.current?.(draft));
    void draftWrites.current
      .then(() => {
        if (mounted.current && sequence === draftSequence.current)
          setDraftError(null);
      })
      .catch((cause) => {
        if (mounted.current && sequence === draftSequence.current)
          setDraftError(errorText(cause));
      });
  }, [screen, selected, selectionInitialized, agent, draftRetry, processing]);
  const running =
    setup.busy || (!setup.error && setup.snapshot?.state === "running");
  const failed =
    !running && (!!setup.error || setup.snapshot?.state === "failed");
  // A restored draft cannot bypass current prerequisite inspection.
  const showingClients = screen === "clients" && state.ready && !setup.busy;
  const showingHistory = screen === "history" && state.ready && !setup.busy;
  const showingMemory = screen === "memory-model" && state.ready && !setup.busy;
  // Pre-activation failures reject setup.run before the setup workflow starts.
  // Keep later setup-stage failures on their normal recovery screen.
  const switchError = migrating && failed && setup.error;
  const showingHardware = (screen === "hardware" || !!switchError) && !running;
  const showingPanel =
    showingClients || showingHistory || showingMemory || showingHardware;
  const complete = screen === "complete" && state.ready;
  const welcome =
    !setupStarted &&
    !showingPanel &&
    !complete &&
    !failed &&
    !state.ready &&
    setup.snapshot?.state !== "running";
  const checking = welcome && setup.busy;
  // Mount the live region empty before its first announcement.
  const [announcementsReady, setAnnouncementsReady] = useState(false);
  useEffect(() => setAnnouncementsReady(true), []);
  useEffect(() => {
    setMessageIndex(0);
    if (!running || state.ready) return;
    const interval = window.setInterval(() => {
      if (!document.hidden) setMessageIndex((i) => i + 1);
    }, 3400);
    return () => window.clearInterval(interval);
  }, [state.activeId, state.ready, running]);
  useEffect(() => {
    if (failed || complete || completeError) heading.current?.focus();
  }, [failed, complete, completeError]);
  const onSelection = useCallback((ids: ClientId[]) => {
    setSelected(ids);
    setSelectionInitialized(true);
  }, []);
  const onFeedback = useCallback(
    (next: typeof feedback) => setFeedback(next),
    []
  );
  const switching = migrating && running && setup.snapshot?.state !== "running";
  const message = switching
    ? `Checking ${migrationTarget} on your Mac…`
    : complete
      ? "You’re all set."
      : failed
        ? "A little hiccup."
        : state.ready
          ? "Your Koed is ready."
          : running && setup.snapshot
            ? state.copy.messages[messageIndex % state.copy.messages.length]
            : setup.busy
              ? "Finding a home for Koed…"
              : "A little less repeating. A lot more creating.";

  async function finish() {
    if (finishLock.current || busyCommand) return;
    finishLock.current = true;
    setFinishing(true);
    setCompleteError(null);
    try {
      const [freshSetup, freshStatus] = await Promise.all([
        setup.inspect(),
        statusStore.refresh()
      ]);
      if (!freshSetup || !setupState(freshSetup).ready) {
        setScreen("setup");
        throw new Error("Local setup needs another check before you finish.");
      }
      if (!clients.some((c) => clientReady(c.id, freshStatus))) {
        setScreen("clients");
        throw new Error(
          "Connect at least one ready, signed-in AI Client before finishing."
        );
      }
      await draftWrites.current;
      // Existing identity and its serialized metadata stay untouched.
      if (!agentSaved.current) {
        await onSaveAgent(agent);
        agentSaved.current = true;
      }
      await onComplete();
    } catch (cause) {
      if (mounted.current) {
        setCompleteError(errorText(cause));
        setFinishing(false);
      }
      finishLock.current = false;
    }
  }
  return (
    <main
      ref={workspace}
      className={`lp-workspace ${showingPanel ? "lp-client-workspace" : ""}`}
    >
      <div className="lp-window-drag" aria-hidden="true" />
      {complete && (
        <div className="lp-celebration confetti-active" data-confetti-container>
          <OnboardingConfetti />
        </div>
      )}
      <section
        className={`lp-loader ${showingPanel ? "lp-client-screen" : ""} ${complete ? "lp-complete-screen" : ""} ${failed ? "lp-setup-error" : ""}`}
        aria-label={
          complete
            ? "All set"
            : showingHardware
              ? "Choose local processing"
              : showingMemory
                ? "Choose a Memory Model"
                : showingHistory
                  ? "Choose conversation history"
                  : showingClients
                    ? "Connect AI Clients"
                    : "Setting up Koed"
        }
      >
        <div className="lp-kin-area">
          <div className="lp-kin-stage">
            <LoadingKin
              initialized={!!setup.snapshot}
              complete={complete || (!showingPanel && state.ready)}
              stage={
                showingMemory || showingHistory
                  ? 1
                  : showingClients
                    ? feedback.scanned
                      ? 1
                      : 0
                    : state.index
              }
              midpointReached={
                !showingPanel && !failed && (state.fraction ?? 0) >= 0.5
              }
              sad={failed || (showingClients && feedback.failed)}
            />
          </div>
          {showingPanel && (
            <div className="lp-kin-caption">
              <p key={feedback.failed ? "failed" : feedback.found}>
                {showingMemory
                  ? "How shall we remember things?"
                  : showingHardware
                    ? "Let’s make ourselves at home."
                    : showingHistory
                      ? "Where shall we start?"
                      : feedback.failed
                        ? "A little hiccup. We can try again."
                        : !feedback.scanned
                          ? "Let’s make some introductions."
                          : feedback.found
                            ? "Looks like we’re in good company."
                            : "A few new faces to meet."}
              </p>
            </div>
          )}
        </div>
        <p
          className={checking ? "lp-inspection-status" : "lp-sr-only"}
          role="status"
        >
          {announcementsReady &&
            !showingPanel &&
            (checking
              ? navigator.platform.startsWith("Mac")
                ? "Checking this Mac…"
                : "Checking this device…"
              : complete
                ? "Setup complete. Your AI Clients are connected."
                : failed
                  ? `Setup paused at ${state.copy.name}. Retry to continue.`
                  : state.ready
                    ? "Setup complete. Choose Next to connect your AI Clients."
                    : running
                      ? `Step ${state.index + 1} of 6: ${state.copy.label}. ${state.copy.description}`
                      : "Choose Get Started to prepare this device.")}
        </p>
        {switchError ? (
          <MlxReviewError
            target={migrationTarget}
            message={switchError}
            onBack={() => {
              setMigrationTarget(undefined);
              setScreen("hardware");
              void setup.inspect();
            }}
          />
        ) : showingHardware ? (
          <HardwareStep
            draft={processing}
            onChoice={setProcessing}
            onBack={() => setScreen("setup")}
            onContinue={(choice) => {
              // A draft records the preference, never consent for a runtime change.
              setProcessing(
                choice && {
                  preference: choice.preference,
                  installCuda: choice.installCuda,
                  expectedRevision: choice.expectedRevision
                }
              );
              setMigrationTarget(
                choice?.confirmMlxSwitch ||
                  choice?.confirmEmbeddingSwitch?.target === "mlx-metal"
                  ? "MLX"
                  : choice?.confirmEmbeddingSwitch
                    ? "GGUF"
                    : undefined
              );
              setSetupStarted(true);
              setScreen("setup");
              // Without a choice, Continue keeps Operator-managed processing.
              void (choice
                ? setup.run(choice)
                : setup.run(undefined, {
                    acknowledgeOperatorProcessing: true
                  }));
            }}
          />
        ) : showingClients ? (
          <ClientSetup
            statusStore={statusStore}
            selected={selected}
            selectionInitialized={selectionInitialized}
            onSelection={onSelection}
            onFeedback={onFeedback}
            onFinished={(connected) => {
              setCompleteError(null);
              setSelected(connected);
              setScreen("history");
            }}
          />
        ) : showingHistory ? (
          <HistoryStep
            disabled={!!busyCommand}
            onBack={() => setScreen("clients")}
            onContinue={() => {
              statusStore.invalidate();
              void statusStore.refresh();
              setScreen("memory-model");
            }}
          />
        ) : showingMemory ? (
          <MemoryModelStep
            portalContainer={workspace}
            connected={selected}
            statusStore={statusStore}
            onBack={() => setScreen("history")}
            onContinue={() => setScreen("complete")}
          />
        ) : welcome ? (
          !checking && (
            <button
              type="button"
              className="lp-primary-button lp-next-button"
              onClick={() => {
                setScreen("hardware");
              }}
            >
              Get Started
            </button>
          )
        ) : (
          <>
            <h1 ref={heading} tabIndex={-1} className="lp-message-window">
              <span key={message} className="lp-scrolling-message">
                {message}
              </span>
            </h1>
            {complete ? (
              <button
                type="button"
                className="lp-primary-button lp-next-button lp-finish-button"
                disabled={finishing || !!busyCommand}
                onClick={() => void finish()}
              >
                {finishing ? "Opening Koed…" : "Let’s go"}
              </button>
            ) : (
              <>
                {failed && (
                  <p className="lp-setup-error-detail" role="alert">
                    {setup.error ??
                      setup.snapshot?.error ??
                      `${state.copy.name} couldn’t finish setting up. Let’s try that step again.`}
                  </p>
                )}
                <SetupProgress
                  runId={setup.snapshot?.runId}
                  state={state}
                  running={running}
                  failed={failed}
                  inspecting={!setup.snapshot}
                />
                {state.ready && !running && (
                  <ProcessingReadiness onReview={() => setScreen("hardware")} />
                )}
                {(switching ||
                  setup.snapshot?.activeStage === "acceleration" ||
                  (failed &&
                    processing?.preference === "auto" &&
                    (!setup.snapshot?.activeStage ||
                      ["services", "verification"].includes(
                        setup.snapshot.activeStage
                      )))) && (
                  <SetupAccelerationActions
                    migrating={migrating}
                    failed={failed}
                    onCpu={(choice) => {
                      setProcessing(choice);
                      void setup.run(choice);
                    }}
                  />
                )}
                {state.ready && !failed && !switching ? (
                  <button
                    type="button"
                    className="lp-primary-button lp-next-button"
                    disabled={running}
                    onClick={() => {
                      setCompleteError(null);
                      setScreen("clients");
                    }}
                  >
                    Next <Arrow />
                  </button>
                ) : (
                  !running &&
                  (failed && migrating ? (
                    <button
                      type="button"
                      className="lp-primary-button lp-next-button"
                      onClick={() => setScreen("hardware")}
                    >
                      Review processing choice
                    </button>
                  ) : setup.error && setup.snapshot?.state !== "failed" ? (
                    <button
                      type="button"
                      className="lp-primary-button lp-next-button"
                      onClick={() => void setup.inspect()}
                    >
                      Check again
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="lp-primary-button lp-next-button"
                        onClick={() =>
                          failed && !setup.snapshot?.reviewProcessing
                            ? void setup.run()
                            : setScreen("hardware")
                        }
                      >
                        {setup.snapshot?.reviewProcessing
                          ? "Review processing choice"
                          : failed
                            ? "Retry step"
                            : "Get Started"}
                      </button>
                      {failed && (
                        <p className="lp-live-detail">
                          Completed steps are retained when you retry.
                          {processing && !setup.snapshot?.reviewProcessing && (
                            <>
                              {" "}
                              <button
                                type="button"
                                className="lp-text-button"
                                onClick={() => setScreen("hardware")}
                              >
                                Review processing choice
                              </button>
                            </>
                          )}
                        </p>
                      )}
                    </>
                  ))
                )}
              </>
            )}
          </>
        )}
        {completeError && (
          <p className="lp-error" role="alert">
            {completeError}
          </p>
        )}
        {draftError && (
          <p className="lp-error" role="alert">
            Could not save setup progress: {draftError}{" "}
            <button
              type="button"
              className="lp-text-button"
              disabled={finishing}
              onClick={() => setDraftRetry((value) => value + 1)}
            >
              Retry saving progress
            </button>
          </p>
        )}
      </section>
    </main>
  );
}
